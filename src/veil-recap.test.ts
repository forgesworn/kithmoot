import { bytesToHex } from '@noble/hashes/utils'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { aggregateEventContributions, contributeEventAssertion, createTrustCircle } from 'nostr-veil/proof'
import { expect, it } from 'vitest'
import {
  createRecapProposal, openRecapOffer, proposalBinding, readRecapProposal, recapBinding, recapTicket,
  sealRecapOffer, signRecapProof, verifyRecapProof,
} from './veil-recap.js'

const keeper = generateSecretKey(), service = generateSecretKey(), secret = generateSecretKey()
const keys = Array.from({ length: 8 }, () => generateSecretKey()), members = keys.map(getPublicKey).sort()
const ticket = recapTicket(secret, 'call-a', 3), now = 1800000000
const context = { room: 'ab'.repeat(32), authority: getPublicKey(keeper), serviceKey: getPublicKey(service),
  binding: recapBinding(ticket), members }

it('binds a five-minute room-only request to the current keeper, call, epoch, node and exact roster', () => {
  const proposal = createRecapProposal(context, keeper, now)
  expect(proposalBinding(proposal)).toBe(context.binding)
  expect(proposal.content).not.toContain(ticket)
  expect(proposal.content).not.toContain('call-a')
  expect(createRecapProposal(context, keeper, now).id).not.toBe(proposal.id)
  expect(readRecapProposal(proposal, context, now + 299).id).toBe(proposal.id)
  for (const change of [
    { binding: recapBinding(recapTicket(secret, 'call-b', 3)) },
    { binding: recapBinding(recapTicket(secret, 'call-a', 4)) },
    { members: [...members.slice(1), getPublicKey(generateSecretKey())] },
    { room: 'cd'.repeat(32) }, { authority: context.serviceKey }, { serviceKey: context.authority },
  ]) expect(() => readRecapProposal(proposal, { ...context, ...change }, now)).toThrow()
  for (const time of [now - 1, now + 300, NaN]) expect(() => readRecapProposal(proposal, context, time)).toThrow()
  expect(() => readRecapProposal({ ...proposal, content: 'record it' }, context, now)).toThrow()
  expect(() => createRecapProposal({ ...context, members: members.slice(1) }, keeper, now)).toThrow()
})

it('links repeat signatures by the same key within a proposal and changes the image for a new proposal', () => {
  const proposal = createRecapProposal(context, keeper, now)
  const first = sealRecapOffer(proposal, context, keys[0], now)
  const repeated = sealRecapOffer(proposal, context, keys[0], now)
  expect(repeated.keyImage).toBe(first.keyImage)
  expect(repeated.envelope).not.toBe(first.envelope)
  const next = createRecapProposal(context, keeper, now)
  expect(sealRecapOffer(next, context, keys[0], now).keyImage).not.toBe(first.keyImage)
})

it('seals a single unit to the collector and accepts exactly three distinct keys once verified', () => {
  const request = createRecapProposal(context, keeper, now)
  const contributions = keys.slice(0, 4).map(key => {
    const { envelope, keyImage } = sealRecapOffer(request, context, key, now)
    expect(envelope).not.toContain(keyImage)
    expect(envelope).not.toContain(getPublicKey(key))
    expect(() => openRecapOffer(envelope, request, members, keeper)).toThrow()
    const opened = openRecapOffer(envelope, request, members, service)
    expect(opened.keyImage).toBe(keyImage)
    return opened
  })
  expect(() => sealRecapOffer(request, context, generateSecretKey(), now)).toThrow()
  expect(() => signRecapProof(request, members, contributions.slice(0, 2), service, now)).toThrow()
  expect(() => signRecapProof(request, members, [contributions[0], contributions[0], contributions[1]], service, now)).toThrow()
  const proof = signRecapProof(request, members, contributions.slice(0, 3), service, now + 3)
  expect(verifyRecapProof(proof, request, context, now + 3)).toBe(true)
  for (const t of [now + 2, now + 300]) expect(verifyRecapProof(proof, request, context, t)).toBe(false)
  expect(verifyRecapProof(proof, createRecapProposal(context, keeper, now), context, now + 3)).toBe(false)
  expect(verifyRecapProof({ ...proof, tags: [] }, request, context, now + 3)).toBe(false)
  const circle = createTrustCircle(members)
  const sign = (selected = contributions, sk = service) => finalizeEvent({
    ...aggregateEventContributions(circle, request.id, selected, { aggregate: 'sum' }), created_at: now,
  }, sk)
  expect(verifyRecapProof(sign(), request, context, now)).toBe(false)
  expect(verifyRecapProof(sign(contributions.slice(1), keeper), request, context, now)).toBe(false)
  const inflated = contributeEventAssertion(circle, request.id, { rank: 2 }, bytesToHex(keys[0]), members.indexOf(getPublicKey(keys[0])))
  expect(verifyRecapProof(sign([inflated, ...contributions.slice(1, 3)]), request, context, now)).toBe(false)
  // Three ring signatures: over 5 s on a slow CI runner.
}, 20_000)
