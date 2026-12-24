import { readFileSync } from 'node:fs'
import { readNodeRoom } from '@forgesworn/fold-kit/node-room'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { afterEach, expect, it, vi } from 'vitest'
import { unwrapSignalEvent, unwrapForwardedSignal, unwrapRtpReady, wrapRtpReady } from '../signal.js'
import { signRtpPlan, type RtpEndpoint } from './rtp-admission.js'
import { collectRtpRequests, requestRtpSlots, readRtpChallenge, sealRtpChallenges, type RtpPermission, type RtpRound } from './rtp-readiness.js'

const { event, permit, plan } = JSON.parse(readFileSync('test/fixtures/forwarded-rtp-admission.json', 'utf8'))
const now = permit.issued
const keeper = new Uint8Array(32).fill(1)
const node = readNodeRoom(event, now)!
const round: RtpRound = { room: node.room, call: plan.call, epoch: 0, operator: plan.operator, serial: 1, nonce: plan.nonce }
const id = (n: number) => n.toString(16).padStart(32, '0')
afterEach(() => vi.useRealTimers())

function fixture(count = 3) {
  vi.useFakeTimers().setSystemTime(now * 1000)
  const keys = Array.from({ length: count }, () => generateSecretKey())
  const allowed: RtpPermission[] = keys.map((sk, i) => ({
    device: getPublicKey(sk), participant: getPublicKey(generateSecretKey()),
    join: id(100 + i), sid: i.toString(16).padStart(8, '0'),
    roles: i < 2 ? ['mic', 'camera', 'screen', 'screen-audio'] : ['mic', 'camera'],
  }))
  const endpoints: RtpEndpoint[] = allowed.map(({ device, participant, sid, join }, i) => ({
    device, participant, sid, join, profile: 'signed-rtp-v1',
    tracks: { mic: id(200 + i), camera: id(300 + i), ...(i < 2 && { screen: id(i + 400), 'screen-audio': id(i + 500) }) },
  }))
  const send = (i: number, changes?: Partial<RtpEndpoint>) =>
    requestRtpSlots(node, round, { ...endpoints[i], ...changes }, keys[i])
  const wraps = keys.map((_, i) => send(i))
  return { keys, allowed, endpoints, wraps, send }
}

it('assembles 32 signed private declarations in roster order, with two presenters', () => {
  const { allowed, endpoints, wraps } = fixture(32)
  const request = wraps[0], options = { recipientSk: keeper, roomId: node.room, now }
  expect(unwrapSignalEvent(request, options)).toBeNull()
  expect(unwrapForwardedSignal(request, options)).toBeNull()
  expect(unwrapRtpReady(request, { ...options, recipientSk: generateSecretKey() })).toBeNull()
  for (const field of [node.room, round.call, round.operator, endpoints[0].participant, endpoints[0].join, endpoints[0].device])
    expect(JSON.stringify(request)).not.toContain(field)
  const accepted = collectRtpRequests(node, round, allowed, wraps.reverse(), keeper)
  expect(accepted.members).toEqual(endpoints)
  expect(signRtpPlan(node, accepted, keeper, now, now + 120).issued).toBe(now)
}, 15000)

it('requires a fresh declaration from every independently admitted device for this exact round', () => {
  const { allowed, wraps, keys, endpoints } = fixture()
  const collect = (changes = {}, events = wraps, roster = allowed) =>
    collectRtpRequests(node, { ...round, ...changes }, roster, events, keeper)
  for (const change of [{ operator: getPublicKey(keys[0]) }, { serial: 2 }, { epoch: 1 },
    { call: id(900) }, { nonce: id(901) }]) expect(() => collect(change)).toThrow()
  expect(() => collect({}, wraps.slice(1))).toThrow()
  expect(() => collect({}, [wraps[1], ...wraps.slice(1)])).toThrow()
  expect(() => collectRtpRequests(node, round, allowed, wraps, keys[0])).toThrow()
  expect(() => collectRtpRequests(node, round, allowed, wraps, keeper, now + 21)).toThrow()
  for (const change of [{ sid: '000000aa' }, { join: id(910) }, { participant: allowed[1].participant },
    { roles: ['mic', 'camera'] as const }])
    expect(() => collect({}, wraps, [{ ...allowed[0], ...change }, ...allowed.slice(1)])).toThrow()
  expect(() => requestRtpSlots(node, round, endpoints[0], keys[1])).toThrow()
  const inner = unwrapRtpReady(wraps[0], { recipientSk: keeper, roomId: node.room, now })!
  for (const change of [{ signer: keys[1] }, { profile: 'legacy' }, { nodeId: id(902) }]) {
    const first = wrapRtpReady({ ...inner.body, nodeId: change.nodeId ?? node.event.id,
      endpoint: { ...endpoints[0], profile: (change.profile ?? 'signed-rtp-v1') as RtpEndpoint['profile'] } },
    { senderSk: change.signer ?? keys[0], recipientPubkey: node.authority })
    expect(() => collect({}, [first, ...wraps.slice(1)])).toThrow()
  }
})

it('rejects reused publications, screen sound without video and excess presenters', () => {
  const { allowed, send, wraps, endpoints } = fixture()
  expect(() => send(0, { tracks: { 'screen-audio': id(9) } })).toThrow()
  allowed[2].roles = ['mic', 'screen']
  for (const tracks of [{ mic: endpoints[0].tracks.mic }, { screen: id(909) }]) {
    const requests = [wraps[0], wraps[1], send(2, { tracks })]
    expect(() => collectRtpRequests(node, round, allowed, requests, keeper)).toThrow()
  }
})

it('accepts only current invitations from the room keeper addressed to this device and join', () => {
  const { keys, allowed } = fixture(32)
  const prompts = sealRtpChallenges(node, round, allowed, keeper)
  expect(prompts).toHaveLength(32)
  const prompt = prompts[0]
  const local = { ...allowed[0], ...round }
  expect(unwrapSignalEvent(prompt, { roomId: node.room, recipientSk: keys[0], now })).toBeNull()
  expect(readRtpChallenge(node, prompt, keys[0], local, 0)).toMatchObject({
    serial: 1, nonce: round.nonce, epoch: 0, roles: allowed[0].roles,
  })
  expect(readRtpChallenge(node, prompt, keys[1], local, 0)).toBeNull()
  expect(readRtpChallenge(node, prompt, keys[0], local, 1)).toBeNull()
  expect(readRtpChallenge(node, prompt, keys[0], local, 0, now + 21)).toBeNull()
  for (const change of [{ join: id(999) }, { epoch: 1 }, { operator: getPublicKey(keys[1]) },
    { sid: '000000ff' }, { call: id(801) }, { participant: allowed[1].participant }])
    expect(readRtpChallenge(node, prompt, keys[0], { ...local, ...change }, 0)).toBeNull()
  expect(() => sealRtpChallenges(node, round, allowed, keys[0])).toThrow()
  allowed[0].roles = ['screen-audio']
  expect(() => sealRtpChallenges(node, round, allowed, keeper)).toThrow()
})
