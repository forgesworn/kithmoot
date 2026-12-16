import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { signEvent } from 'nostr-veil'
import { buildAdvisoryMotion, createAdvisoryVote } from 'nostr-veil/profiles'
import { createTrustCircle, contributeEventAssertion } from 'nostr-veil/proof'
import { expect, it } from 'vitest'
import { VEIL_POLL_MAX_VOTERS, type VeilPollView } from '../../veil-room-poll.js'
import { nodeHttp } from './http.js'
import { NodeLedger } from './ledger.js'
import type { NodeSupervisor } from './supervisor.js'

const rehearsal = process.env.KITHMOOT_REHEARSE_VEIL_AUDIENCE === '1'

it('collects anonymous ballots for a fixed roster and publishes a consistent tally after restart', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'kithmoot-poll-'))
  const origin = 'https://node.example', room = '35'.repeat(32)
  const keeper = generateSecretKey(), authority = getPublicKey(keeper), outsider = generateSecretKey()
  const voters = Array.from({ length: rehearsal ? 8 : VEIL_POLL_MAX_VOTERS }, () => generateSecretKey())
  const members = voters.map(getPublicKey), circle = createTrustCircle(members)
  const startsAt = 1900000000, closesAt = startsAt + 60
  let now = startsAt
  const options = { host: 'node.example', serviceKey: getPublicKey(generateSecretKey()), salt: 'synthetic', now: () => now }
  let ledger: NodeLedger | undefined, server: ReturnType<typeof nodeHttp> | undefined, base: string
  const start = async () => {
    ledger = new NodeLedger(join(directory, 'ledger.sqlite'), options)
    const supervisor = { ledger, host: options.host, now: options.now } as NodeSupervisor
    server = nodeHttp(supervisor, { origin, origins: [], serviceKey: options.serviceKey })
    // Ballots and the tally check are synchronous proof work on the server's
    // own event loop. Run past the node's five-second idle timeout, the server
    // closes a pooled socket just as fetch reuses it, and the request fails
    // with ECONNRESET on a slow machine. Real clients are other processes, so
    // the fixture keeps idle connections open instead.
    server.keepAliveTimeout = 0
    await once(server.listen(0, '127.0.0.1'), 'listening')
    base = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  }
  const stop = async () => {
    const listener = server
    if (listener) await new Promise<void>((resolve, reject) => {
      listener.close(error => error ? reject(error) : resolve())
      listener.closeAllConnections()
    })
    server = undefined
    ledger?.close()
    ledger = undefined
  }
  const post = (action: string, data: unknown, signer?: Uint8Array, viewerAddress?: string) => {
    const path = '/node/v1/polls/' + action, body = JSON.stringify(data)
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    // The fixture's trusted proxy attribution represents different audience devices on loopback.
    if (viewerAddress) headers['X-Forwarded-For'] = viewerAddress
    if (signer) {
      const proof = finalizeEvent({ kind: 27235, created_at: now, content: '', tags: [
        ['u', origin + path], ['method', 'POST'], ['payload', createHash('sha256').update(body).digest('hex')],
        ['nonce', randomBytes(32).toString('base64url')],
      ] }, signer)
      headers.authorization = 'Nostr ' + Buffer.from(JSON.stringify(proof)).toString('base64')
    }
    return fetch(base + path, { method: 'POST', body, headers, signal: AbortSignal.timeout(10_000) })
  }
  const audience = async (expected: VeilPollView) => {
    const timings: number[] = []
    let next = 0
    await Promise.all(Array.from({ length: 24 }, async () => {
      while (next < 2000) {
        const viewer = next++
        const start = performance.now()
        const address = `198.18.${Math.floor(viewer / 254)}.${viewer % 254 + 1}`
        const response = await post('view', { poll: expected.poll }, undefined, address)
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual(expected)
        timings.push(performance.now() - start)
      }
    }))
    timings.sort((a, b) => a - b)
    expect(timings).toHaveLength(2000)
    return { viewers: timings.length, p95Ms: Math.round(timings[Math.ceil(timings.length * .95) - 1]) }
  }
  const organiserSecret = Buffer.from(keeper).toString('hex')
  const motion = signEvent(buildAdvisoryMotion({ roundId: 'test', question: 'Approve the agenda?',
    circleId: circle.circleId, opensAt: startsAt, closesAt, quorum: 2 }), organiserSecret)
  const poll = motion.id
  const manage = (action: string, data: object = {}, signer = keeper) => post('manage', { room, action, ...data }, signer)
  const vote = createAdvisoryVote(motion, circle, authority)
  const ballot = (index: number, rank: number) => contributeEventAssertion(circle, poll, { rank },
    Buffer.from(voters[index]).toString('hex'), circle.members.indexOf(members[index]))
  try {
    await start()
    ledger!.enrol({ room, authority, inviter: authority })
    expect((await manage('open', { motion, members }, outsider)).status).toBe(403)
    expect((await manage('open', { motion, members: members.slice(1) })).status).toBe(400)
    expect((await manage('open', { motion, members })).status).toBe(200)
    expect((await manage('open', { motion, members })).status).toBe(200)
    const { polls } = await (await manage('list')).json()
    expect(polls).toHaveLength(1)
    const { ticket } = polls[0]
    const first = ballot(0, 1), second = ballot(1, 0)
    const summary = { poll, question: motion.content, closesAt }
    expect(await (await post('view', { poll })).json()).toEqual({ ...summary, phase: 'open' })
    expect((await post('view', { poll, ticket: '00'.repeat(32) })).status).toBe(404)
    expect(await (await post('view', { poll, ticket })).json()).toEqual({ ...summary, phase: 'open', motion, members: circle.members })
    const cast = (contribution: unknown, signer?: Uint8Array) => post('ballot', { poll, ticket, contribution }, signer)
    expect((await cast(first, outsider)).status).toBe(400)
    expect((await cast({ ...first, metrics: { rank: 0 } })).status).toBe(400)
    expect((await manage('prepare', { poll })).status).toBe(409)
    expect(await (await cast(first)).json()).toEqual({ accepted: true, keyImage: first.keyImage })
    expect((await cast(ballot(0, 1))).status).toBe(200)
    expect((await cast(ballot(0, 0))).status).toBe(409)
    expect((await cast(second)).status).toBe(200)
    const readsWhileVoting = rehearsal ? audience({ ...summary, phase: 'open' }) : Promise.resolve(undefined)
    const timedVote = async (index: number) => {
      const contribution = ballot(index, index % 2 === 0 ? 1 : 0)
      const start = performance.now(), response = await cast(contribution)
      expect(await response.json()).toEqual({ accepted: true, keyImage: contribution.keyImage })
      return { status: response.status, ackMs: Math.round(performance.now() - start) }
    }
    const [openAudience, remaining] = await Promise.all([readsWhileVoting,
      Promise.all(voters.slice(2).map((_, index) => timedVote(index + 2)))])
    expect(remaining.map(result => result.status)).toEqual(voters.slice(2).map(() => 200))

    // A second group shares one enrolment key. A private link only opens its own
    // roster, and a new motion scopes the same key's ballot to that poll.
    const otherMembers = [members[0], getPublicKey(outsider)].sort(), otherCircle = createTrustCircle(otherMembers)
    const otherMotion = signEvent(buildAdvisoryMotion({ roundId: 'other-group', question: 'Keep the timeslot?',
      circleId: otherCircle.circleId, opensAt: startsAt, closesAt, quorum: 1 }), organiserSecret)
    expect((await manage('open', { motion: otherMotion, members: otherMembers })).status).toBe(200)
    const otherPoll = (await (await manage('list')).json()).polls.find((row: { id: string }) => row.id === otherMotion.id)
    expect(await (await post('view', { poll: otherMotion.id })).json()).toEqual({ poll: otherMotion.id,
      question: otherMotion.content, closesAt, phase: 'open' })
    expect((await post('view', { poll: otherMotion.id, ticket })).status).toBe(404)
    expect((await (await post('view', { poll: otherMotion.id, ticket: otherPoll.ticket })).json()).members).toEqual(otherMembers)
    const otherBallot = contributeEventAssertion(otherCircle, otherMotion.id, { rank: 1 },
      Buffer.from(voters[0]).toString('hex'), otherCircle.members.indexOf(members[0]))
    expect(otherBallot.keyImage).not.toBe(first.keyImage)

    await stop()
    await start()
    expect(await (await cast(first)).json()).toEqual({ accepted: true, keyImage: first.keyImage })
    now = closesAt
    expect((await cast(first)).status).toBe(409)
    const { template } = await (await manage('prepare', { poll })).json()
    const tally = signEvent(template, organiserSecret)
    const counts = { ayes: voters.length / 2, noes: voters.length / 2, turnout: voters.length }
    expect(vote.verifyTally(tally, now)).toMatchObject({ valid: true, ...counts })
    const modified = finalizeEvent({ ...template, content: 'Different tally' }, keeper)
    expect((await manage('publish', { poll, tally: modified })).status).toBe(400)
    expect((await manage('publish', { poll, tally })).status).toBe(200)
    expect((await manage('publish', { poll, tally })).status).toBe(200)
    expect(await (await post('view', { poll })).json()).toEqual({ ...summary, phase: 'counted', counts })
    if (rehearsal) {
      const countedAudience = await audience({ ...summary, phase: 'counted', counts })
      const report = { scenario: 'loopback poll', voters: voters.length, openAudience, countedAudience,
        concurrentVoteAckMaxMs: Math.max(...remaining.map(result => result.ackMs)), restarted: true, counts }
      process.stdout.write(JSON.stringify(report) + '\n')
    }
    const privateView = await (await post('view', { poll, ticket })).text()
    expect(Buffer.byteLength(privateView)).toBeLessThan(65536)
    expect(JSON.parse(privateView)).toMatchObject({ tally })
    now += 86400
    ledger!.collect()
    expect((await post('view', { poll, ticket })).status).toBe(404)
  } finally {
    await stop()
    rmSync(directory, { recursive: true, force: true })
  }
}, 45_000)
