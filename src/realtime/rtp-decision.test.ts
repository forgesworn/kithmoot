import { readFileSync } from 'node:fs'
import { readNodeRoom } from '@forgesworn/fold-kit/node-room'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { afterEach, expect, it, vi } from 'vitest'
import { unwrapSignalEvent, unwrapForwardedSignal, wrapRtpDecision } from '../signal.js'
import { readRtpDecision, sealRtpDecisions } from './rtp-decision.js'
import { signRtpPlan, type RtpPlan } from './rtp-admission.js'

const fixture = (name: string) => JSON.parse(readFileSync('test/fixtures/forwarded-rtp-' + name + '.json', 'utf8'))
const { event, permit } = fixture('admission')
const now = permit.issued
const keeper = new Uint8Array(32).fill(1)
const node = readNodeRoom(event, now)!
const secret = new Uint8Array(32).fill(85)
afterEach(() => vi.useRealTimers())

it('reads the same private keeper decision as Android, excluding ordinary signals and track grants', () => {
  const { wrap, digest } = fixture('decision')
  const options = { roomId: node.room, recipientSk: secret, now }
  expect(readRtpDecision(node, wrap, secret, now)?.digest).toBe(digest)
  expect(unwrapSignalEvent(wrap, options)).toBeNull()
  expect(unwrapForwardedSignal(wrap, options)).toBeNull()
  expect(readRtpDecision(node, wrap, generateSecretKey(), now)).toBeNull()
  expect(readRtpDecision(node, wrap, secret, now + 21)).toBeNull()
  expect(readRtpDecision(node, { ...wrap, content: wrap.content.slice(1) }, secret, now)).toBeNull()
})

it('only accepts a keeper message carrying a verified permit for the addressed member', () => {
  vi.useFakeTimers().setSystemTime(now * 1000)
  const { plan } = fixture('admission')
  const target = { senderSk: keeper, recipientPubkey: getPublicKey(secret) }
  expect(readRtpDecision(node, wrapRtpDecision(plan, permit, target), secret, now)).toBeNull()
  plan.members[0].device = target.recipientPubkey
  const signed = signRtpPlan(node, plan, keeper, now, now + 180)
  const unauthorised = wrapRtpDecision(plan, signed, { ...target, senderSk: generateSecretKey() })
  expect(readRtpDecision(node, unauthorised, secret, now)).toBeNull()
  expect(readRtpDecision(node, wrapRtpDecision(plan, permit, target), secret, now)).toBeNull()
  expect(() => sealRtpDecisions(node, plan, signed, generateSecretKey())).toThrow()
  const [wrap] = sealRtpDecisions(node, plan, signed, keeper)
  expect(readRtpDecision(node, wrap, secret, now)?.plan).toEqual(plan)
})

it('keeps the signal age limit separate from the signed meeting deadline', () => {
  vi.useFakeTimers().setSystemTime(now * 1000)
  const { plan } = fixture('admission')
  plan.members[0].device = getPublicKey(secret)
  const signed = signRtpPlan(node, plan, keeper, now, now + 180)
  const [original] = sealRtpDecisions(node, plan, signed, keeper)
  const approved = readRtpDecision(node, original, secret)!
  vi.advanceTimersByTime(21_000)
  expect(readRtpDecision(node, original, secret)).toBeNull()
  const [fresh] = sealRtpDecisions(node, approved.plan, approved.permit, keeper)
  expect(readRtpDecision(node, fresh, secret)).toEqual(approved)
  vi.advanceTimersByTime(159_000)
  expect(() => sealRtpDecisions(node, approved.plan, approved.permit, keeper)).toThrow()
})

it('delivers a full 32-device plan in private addressed envelopes and excludes a removed join on change', () => {
  vi.useFakeTimers().setSystemTime(now * 1000)
  const plan: RtpPlan = fixture('admission').plan
  const keys = Array.from({ length: 32 }, () => generateSecretKey())
  const id = (n: number) => n.toString(16).padStart(32, '0')
  plan.members = keys.map((sk, i) => ({
    device: getPublicKey(sk), participant: getPublicKey(generateSecretKey()),
    profile: 'signed-rtp-v1', join: id(100 + i), sid: i.toString(16).padStart(8, '0'),
    tracks: { mic: id(i + 200), camera: id(i + 300), ...(i < 2 && { screen: id(400 + i), 'screen-audio': id(500 + i) }) },
  }))
  const send = () => sealRtpDecisions(node, plan, signRtpPlan(node, plan, keeper, now, now + 200), keeper)
  const first = send()
  expect(first).toHaveLength(32)
  for (const [i, event] of first.entries()) {
    expect(readRtpDecision(node, event, keys[i], now)?.plan).toEqual(plan)
    const wire = JSON.stringify(event)
    for (const value of [node.room, node.authority, plan.call, plan.operator, plan.members[i].join,
      plan.members[i].participant, plan.members[(i + 1) % 32].device]) expect(wire).not.toContain(value)
  }
  plan.members = plan.members.slice(0, 31)
  plan.serial++
  plan.nonce = id(600)
  const next = send()
  expect(next).toHaveLength(31)
  for (const event of next) expect(readRtpDecision(node, event, keys[31], now)).toBeNull()
}, 15000)
