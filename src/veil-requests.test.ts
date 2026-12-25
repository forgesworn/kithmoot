import { generateSecretKey, getPublicKey, finalizeEvent } from 'nostr-tools/pure'
import { expect, it } from 'vitest'
import { collective, requestActions, type RequestAction } from './veil-requests.js'
import { createRecapProposal, readRecapProposal, recapBinding, recapTicket, sealRecapOffer, verifyRecapProof } from './veil-recap.js'

const keeper = generateSecretKey(), service = generateSecretKey(), secret = generateSecretKey()
const keys = Array.from({ length: 8 }, () => generateSecretKey()), members = keys.map(getPublicKey).sort()
const ticket = collective.ticket(secret, 'call', 3), now = 1800000000
const context = { room: 'ab'.repeat(32), authority: getPublicKey(keeper), serviceKey: getPublicKey(service),
  binding: recapBinding(ticket), members }

it('binds all choices and their order, wording and thresholds to a fresh, call-specific window', () => {
  const event = collective.create(context, keeper, now)
  for (const other of [recapTicket(secret, 'call', 3), collective.ticket(secret, 'call', 4), collective.ticket(secret, 'other', 3)]) {
    expect(other).not.toBe(ticket)
    expect(() => collective.read(event, { ...context, binding: recapBinding(other) }, now)).toThrow()
  }
  expect(collective.read(event, context, now + 299).id).toBe(event.id)
  expect(() => collective.read(event, context, now + 300)).toThrow()
  expect(() => readRecapProposal(event, context, now)).toThrow()
  expect(() => collective.read(createRecapProposal(context, keeper, now), context, now)).toThrow()
  const values = JSON.parse(event.content)
  const choices = values[9]
  expect(choices.map(([id, count]: [string, number]) => [id, count])).toEqual([
    ['recap', 3], ['break', 3], ['ballot', 5], ['follow-up', 3],
  ])
  for (const change of [choices.slice(1), [...choices].reverse(), [...choices, choices[0]],
    choices.map(([id, n, text]: [string, number, string]) => [id, n, text + '!']),
    choices.map(([id, , text]: [string, number, string]) => [id, 1, text])]) {
    const edited = finalizeEvent({ kind: event.kind, tags: [], created_at: now,
      content: JSON.stringify([...values.slice(0, 9), change]) }, keeper)
    expect(() => collective.read(edited, context, now)).toThrow()
  }
  expect(() => collective.subject(event, 'anything' as RequestAction)).toThrow()
})

it.each(requestActions)('isolates keys, offers and proofs for $id', ({ id, target }) => {
  const window = collective.create(context, keeper, now)
  const other = id === 'break' ? 'recap' : 'break'
  const next = collective.create(context, keeper, now)
  const offers = keys.slice(0, target).map(key => collective.seal(window, context, key, now, id))
  expect(collective.seal(window, context, keys[0], now, id).keyImage).toBe(offers[0].keyImage)
  expect(collective.seal(window, context, keys[0], now, other).keyImage).not.toBe(offers[0].keyImage)
  expect(collective.seal(next, context, keys[0], now, id).keyImage).not.toBe(offers[0].keyImage)
  const legacy = createRecapProposal(context, keeper, now)
  const old = sealRecapOffer(legacy, context, keys[0], now)
  for (const envelope of [old.envelope, collective.seal(window, context, keys[0], now, other).envelope]) {
    expect(() => collective.open(envelope, window, members, service, id)).toThrow()
  }
  const units = offers.map(({ envelope }) => collective.open(envelope, window, members, service, id))
  expect(() => collective.sign(window, members, units.slice(1), service, now, id)).toThrow()
  const proof = collective.sign(window, members, units, service, now, id)
  expect(collective.verify(proof, window, context, now, id)).toBe(true)
  expect(collective.verify(proof, next, context, now, id)).toBe(false)
  expect(collective.verify(proof, window, context, now, other)).toBe(false)
  expect(collective.verify(proof, window, context, now + 300, id)).toBe(false)
  expect(verifyRecapProof(proof, legacy, context, now)).toBe(false)
  // Many ring signatures: over 5 s on a busy machine or a slow CI runner.
}, 20_000)
