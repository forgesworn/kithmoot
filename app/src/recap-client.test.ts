import { readNodeRoom, signNodeRoom } from '@forgesworn/fold-kit/node-room'
import { bytesToHex } from '@noble/hashes/utils'
import { generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { expect, it, vi } from 'vitest'
import { deriveRoom } from '../../src/room.js'
import { createAdmissionChallenge } from 'nostr-veil/profiles'
import { createTrustCircle } from 'nostr-veil/proof'
import { createRecapProposal, openRecapOffer, proposalBinding, recapBinding, recapTicket, sealRecapOffer, signRecapProof } from '../../src/veil-recap.js'
import { authoriseBrowserVeil, nodeVeilRoster } from './node-veil-admission.js'
import { recapClient } from './recap-client.js'

function enabledInfo(node: { origin: string; serviceKey: string }) {
  return Response.json({ v: 1, profile: 'kithmoot-node/1', origin: node.origin, serviceKey: node.serviceKey, recapPilot: true })
}

it('sends only a sealed request and retries those exact bytes without an account or key file', async () => {
  const now = 1900000000, endsAt = now + 1000
  const secret = generateSecretKey(), authoritySk = generateSecretKey(), service = generateSecretKey()
  const room = deriveRoom(secret).roomId, origin = 'https://node.example', serviceKey = getPublicKey(service)
  const node = readNodeRoom(signNodeRoom({ authoritySk, room, origin, serviceKey, now, endsAt }), now)!
  const state = { node, secret, participant: getPublicKey(generateSecretKey()), deviceSk: generateSecretKey(),
    phase: 'active' as const, epochHint: 0, startsAt: now }
  const keys = Array.from({ length: 8 }, () => generateSecretKey()), members = keys.map(getPublicKey).sort()
  const veil = { startsAt: now, members }, roster = JSON.stringify(nodeVeilRoster(node, veil))
  let proposal: Event, active = true, bad = false
  const attempts: string[] = [], signal = new AbortController().signal
  const fetcher: typeof fetch = async (url, init) => {
    if (url === node.origin + '/node/v1/info') return enabledInfo(node)
    const text = String(init!.body), body = JSON.parse(text)
    const auth = new Headers(init!.headers).has('Authorization')
    if (url === origin + '/node/v1/recap/manage') {
      expect(auth).toBe(true)
      proposal = body.proposal
      return Response.json({ id: proposal.id })
    }
    expect(auth).toBe(false)
    expect(init).toMatchObject({ credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' })
    expect(recapBinding(body.ticket)).toBe(proposalBinding(proposal))
    if (url === origin + '/node/v1/recap/view') return Response.json({ proposal, ...(bad ? { proof: proposal } : {}) })
    expect(Object.keys(body).sort()).toEqual(['envelope', 'id', 'ticket'])
    attempts.push(text)
    const offer = openRecapOffer(body.envelope, proposal, members, service)
    if (attempts.length === 1) throw Error('Acknowledgement lost')
    return Response.json({ accepted: true, keyImage: offer.keyImage })
  }
  const epochSecret = generateSecretKey()
  const options = { now: () => now, current: () => active, call: 'call-a', epoch: 1, epochSecret, fetcher, compose: vi.fn() }
  const host = recapClient({ ...state, authoritySk, veil }, options)
  const { id } = await host.open(signal)
  expect(proposalBinding(proposal!)).toBe(recapBinding(recapTicket(epochSecret, 'call-a', 1)))
  expect(proposalBinding(proposal!)).not.toBe(recapBinding(recapTicket(secret, 'call-a', 1)))
  const client = recapClient(state, options)
  expect(client.host).toBe(false)
  expect(client.needsRoster).toBe(true)
  expect(await client.view(signal)).toEqual({ id, expires: now + 300, phase: 'open' as const })
  const keyFile = new File([bytesToHex(keys[0])], 'key.txt')
  await expect(client.offer(id, '{}', keyFile, signal)).rejects.toThrow()
  expect(attempts).toHaveLength(0)
  await expect(client.offer(id, roster, keyFile, signal)).rejects.toThrow()
  expect(client.canRetry(id)).toBe(true)
  await client.retry(id, signal)
  expect(attempts).toEqual([attempts[0], attempts[0]])
  expect(attempts[0]).not.toContain(bytesToHex(keys[0]))
  expect(client.canRetry(id)).toBe(false)
  bad = true
  await expect(client.view(signal)).rejects.toThrow()
  active = false
  await expect(client.offer(id, roster, keyFile, signal)).rejects.toThrow()
  expect(attempts).toHaveLength(2)
})

it('uses only the circle ID from a successful live admission and refuses a different signed roster', async () => {
  const now = 1900000000, endsAt = now + 1000
  const secret = generateSecretKey(), authoritySk = generateSecretKey(), service = generateSecretKey()
  const room = deriveRoom(secret).roomId, serviceKey = getPublicKey(service)
  const node = readNodeRoom(signNodeRoom({ authoritySk, room, origin: 'https://node.example', serviceKey, now, endsAt }), now)!
  const deviceSk = generateSecretKey(), applicantPubkey = getPublicKey(deviceSk)
  const keys = Array.from({ length: 8 }, () => generateSecretKey()), members = keys.map(getPublicKey).sort()
  const roster = nodeVeilRoster(node, { startsAt: now, members })
  const challenge = createAdmissionChallenge({ applicantPubkey, audience: roster.audience, issuedAt: now,
    expiresAt: now + 120, nonce: '15'.repeat(32) })
  const signal = new AbortController().signal, file = new File([bytesToHex(keys[0])], 'key.txt')
  const context = { room, authority: node.authority, serviceKey, members, binding: recapBinding(recapTicket(secret, 'call-a', 0)) }
  let proposal = createRecapProposal(context, authoritySk, now), offers = 0
  const fetcher: typeof fetch = async (url, init) => {
    if (url === node.origin + '/node/v1/info') return enabledInfo(node)
    if (String(url).endsWith('/challenge')) return Response.json(challenge)
    if (String(url).endsWith('/admit')) return Response.json({ sessionPubkey: applicantPubkey, expiresAt: endsAt })
    if (String(url).endsWith('/view')) return Response.json({ proposal })
    const { envelope } = JSON.parse(String(init!.body))
    offers++
    return Response.json({ accepted: true, keyImage: openRecapOffer(envelope, proposal, members, service).keyImage })
  }
  const options = { now: () => now, current: () => true, call: 'call-a', epoch: 0, epochSecret: secret, fetcher, compose: vi.fn() }
  const prove = (remember?: boolean) => authoriseBrowserVeil(node, deviceSk, options, undefined,
    input => input.prove(JSON.stringify(roster), file, signal), remember)
  expect(await prove()).toBeUndefined()
  const admittedCircle = await prove(true)
  expect(admittedCircle).toEqual({ id: createTrustCircle(members).circleId, size: 8 })
  const client = recapClient({ node, deviceSk, secret, participant: getPublicKey(generateSecretKey()),
    phase: 'active', epochHint: 0, startsAt: now, admittedCircle: admittedCircle || undefined }, options)
  expect(client.needsRoster).toBe(false)
  await client.view(signal)
  await client.offer(proposal.id, '', file, signal)
  expect(offers).toBe(1)
  proposal = createRecapProposal({ ...context, members: [...members.slice(1), getPublicKey(generateSecretKey())].sort() }, authoritySk, now)
  await expect(client.view(signal)).rejects.toThrow()
  await expect(client.offer(proposal.id, '', file, signal)).rejects.toThrow()
  expect(offers).toBe(1)
})

it('sends a stop for the exact proposal if the panel closes before the open reply', async () => {
  const now = 1900000000, secret = generateSecretKey(), authoritySk = generateSecretKey()
  const node = readNodeRoom(signNodeRoom({ authoritySk, room: deriveRoom(secret).roomId, origin: 'https://node.example',
    serviceKey: getPublicKey(generateSecretKey()), now, endsAt: now + 600 }), now)!
  const controller = new AbortController(), actions: string[] = []
  const fetcher: typeof fetch = async (url, init) => {
    if (url === node.origin + '/node/v1/info') return enabledInfo(node)
    const body = JSON.parse(String(init!.body))
    actions.push(body.action + '/' + (body.id ?? body.proposal.id))
    if (body.action === 'open') { controller.abort(); throw Error('Aborted in transit') }
    return Response.json({ id: body.id })
  }
  const host = recapClient({ node, secret, authoritySk, participant: getPublicKey(generateSecretKey()),
    deviceSk: generateSecretKey(), phase: 'active', epochHint: 0, startsAt: now,
    veil: { startsAt: now, members: Array.from({ length: 8 }, () => getPublicKey(generateSecretKey())).sort() } },
  { now: () => now, current: () => true, call: 'call-a', epoch: 0, epochSecret: secret, fetcher, compose: vi.fn() })
  await expect(host.open(controller.signal)).rejects.toThrow()
  expect(actions).toEqual([expect.stringMatching(/^open\//), actions[0].replace('open/', 'close/')])
})

it('distinguishes an absent round from an older node and a room with less than five minutes left', async () => {
  let now = 1900000000
  const secret = generateSecretKey(), authoritySk = generateSecretKey()
  const node = readNodeRoom(signNodeRoom({ authoritySk, room: deriveRoom(secret).roomId, origin: 'https://node.example',
    serviceKey: getPublicKey(generateSecretKey()), now, endsAt: now + 300 }), now)!
  let error = 'not-found'
  const fetcher: typeof fetch = async url => url === node.origin + '/node/v1/info' ? enabledInfo(node) : Response.json({ error }, { status: 404 })
  const host = recapClient({ node, secret, authoritySk, participant: getPublicKey(generateSecretKey()),
    deviceSk: generateSecretKey(), phase: 'active', epochHint: 0, startsAt: now,
    veil: { startsAt: now, members: Array.from({ length: 8 }, () => getPublicKey(generateSecretKey())).sort() } },
  { now: () => now, current: () => true, call: 'call-a', epoch: 0, epochSecret: secret, fetcher, compose: vi.fn() })
  const signal = new AbortController().signal
  expect(await host.view(signal)).toBe('unsupported')
  error = 'recap-not-found'
  expect(await host.view(signal)).toBeNull()
  now++
  expect(await host.view(signal)).toBe('too-late')
})

it('compares a returning guest’s private roster locally before confirming an existing result', async () => {
  let now = 1900000000
  const secret = generateSecretKey(), authoritySk = generateSecretKey(), service = generateSecretKey()
  const node = readNodeRoom(signNodeRoom({ authoritySk, room: deriveRoom(secret).roomId, origin: 'https://node.example',
    serviceKey: getPublicKey(service), now, endsAt: now + 600 }), now)!
  const keys = Array.from({ length: 8 }, () => generateSecretKey()), members = keys.map(getPublicKey).sort()
  const context = { room: node.room, authority: node.authority, serviceKey: node.serviceKey, members,
    binding: recapBinding(recapTicket(secret, 'call-a', 0)) }
  const result = () => {
    const proposal = createRecapProposal(context, authoritySk, now)
    const offers = keys.slice(0, 3).map(key => openRecapOffer(sealRecapOffer(proposal, context, key, now).envelope, proposal, members, service))
    return { proposal, proof: signRecapProof(proposal, members, offers, service, now) }
  }
  let data = result()
  const readView = vi.fn(() => Response.json(data))
  const fetcher: typeof fetch = async url => url === node.origin + '/node/v1/info' ? enabledInfo(node) : readView()
  const client = recapClient({ node, secret, participant: getPublicKey(generateSecretKey()), deviceSk: generateSecretKey(),
    phase: 'active', epochHint: 0, startsAt: now }, { now: () => now, current: () => true,
    call: 'call-a', epoch: 0, epochSecret: secret, fetcher, compose: vi.fn() })
  const signal = new AbortController().signal, id = data.proposal.id
  const roster = JSON.stringify(nodeVeilRoster(node, { startsAt: now, members }))
  const other = JSON.stringify(nodeVeilRoster(node, { startsAt: now, members: [...members.slice(1), getPublicKey(generateSecretKey())] }))
  expect(await client.view(signal)).toMatchObject({ id, phase: 'check-roster' })
  expect(() => client.checkRoster(id, other)).toThrow()
  expect(client.checkRoster(id, roster)).toMatchObject({ id, phase: 'verified' })
  expect(readView).toHaveBeenCalledTimes(1)
  expect(await client.view(signal)).toMatchObject({ id, phase: 'verified' })
  client.clear()
  expect(await client.view(signal)).toMatchObject({ id, phase: 'check-roster' })
  client.checkRoster(id, roster)
  data = result()
  expect(await client.view(signal)).toMatchObject({ phase: 'check-roster' })
  expect(() => client.checkRoster(id, roster)).toThrow()
  now += 300
  expect(() => client.checkRoster(data.proposal.id, roster)).toThrow()
  expect(readView).toHaveBeenCalledTimes(4)
})

it.each([
  { lost: true, included: true }, { lost: true, included: false },
  { lost: false, included: true }, { lost: false, included: false },
])('checks local support against the frozen proof (lost $lost, included $included)', async ({ lost, included }) => {
  const now = 1900000000, secret = generateSecretKey(), authoritySk = generateSecretKey(), service = generateSecretKey()
  const node = readNodeRoom(signNodeRoom({ authoritySk, room: deriveRoom(secret).roomId, origin: 'https://node.example',
    serviceKey: getPublicKey(service), now, endsAt: now + 600 }), now)!
  const keys = Array.from({ length: 8 }, () => generateSecretKey()), members = keys.map(getPublicKey).sort()
  const context = { room: node.room, authority: node.authority, serviceKey: node.serviceKey, members,
    binding: recapBinding(recapTicket(secret, 'call-a', 0)) }
  const proposal = createRecapProposal(context, authoritySk, now)
  const contributions = keys.slice(0, 3).map(key => openRecapOffer(sealRecapOffer(proposal, context, key, now).envelope, proposal, members, service))
  let proof: Event | undefined
  const fetcher: typeof fetch = async (url, init) => {
    if (url === node.origin + '/node/v1/info') return enabledInfo(node)
    if (String(url).endsWith('/view')) return Response.json({ proposal, proof })
    const offered = openRecapOffer(JSON.parse(String(init!.body)).envelope, proposal, members, service)
    if (included) contributions[2] = offered
    proof = signRecapProof(proposal, members, contributions, service, now)
    if (lost) throw Error('Reply lost')
    return Response.json({ accepted: true, keyImage: offered.keyImage })
  }
  const client = recapClient({ node, secret, participant: getPublicKey(generateSecretKey()), deviceSk: generateSecretKey(),
    phase: 'active', epochHint: 0, startsAt: now }, { now: () => now, current: () => true,
    call: 'call-a', epoch: 0, epochSecret: secret, fetcher, compose: vi.fn() })
  const signal = new AbortController().signal
  await client.view(signal)
  const file = new File([bytesToHex(keys[3])], 'enrolment.txt')
  const roster = JSON.stringify(nodeVeilRoster(node, { startsAt: now, members }))
  const submitted = client.offer(proposal.id, roster, file, signal)
  if (lost) await expect(submitted).rejects.toThrow()
  else await submitted
  expect(client.canRetry(proposal.id)).toBe(lost)
  expect(await client.view(signal)).toMatchObject({ phase: 'verified', included })
  expect(client.canRetry(proposal.id)).toBe(false)
})

it('checks the pinned node before sending a call ticket, roster or signature', async () => {
  const now = 1900000000, secret = generateSecretKey(), authoritySk = generateSecretKey()
  const node = readNodeRoom(signNodeRoom({ authoritySk, room: deriveRoom(secret).roomId, origin: 'https://node.example',
    serviceKey: getPublicKey(generateSecretKey()), now, endsAt: now + 600 }), now)!
  const enabled = { v: 1, profile: 'kithmoot-node/1', origin: node.origin, serviceKey: node.serviceKey, recapPilot: true }
  for (const override of [{ recapPilot: undefined }, { recapPilot: false }, { recapPilot: 'true' }, { serviceKey: '0'.repeat(64) },
    { origin: 'https://other.example' }, { profile: 'another' }]) {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ ...enabled, ...override }))
    const host = recapClient({ node, secret, authoritySk, participant: getPublicKey(generateSecretKey()),
      deviceSk: generateSecretKey(), phase: 'active', epochHint: 0, startsAt: now,
      veil: { startsAt: now, members: Array.from({ length: 8 }, () => getPublicKey(generateSecretKey())).sort() } },
    { now: () => now, current: () => true, call: 'call-a', epoch: 0, epochSecret: secret, fetcher, compose: vi.fn() })
    const signal = new AbortController().signal
    expect(await host.view(signal)).toBe('unsupported')
    await expect(host.open(signal)).rejects.toThrow()
    for (const [url, init] of fetcher.mock.calls) {
      expect(url).toBe(node.origin + '/node/v1/info')
      expect(init).toMatchObject({ credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store' })
      expect(init?.body).toBeUndefined()
      expect(new Headers(init?.headers).has('authorization')).toBe(false)
    }
    expect(fetcher).toHaveBeenCalled()
  }
})

it('discards a pending offer when the operator disables the pilot before retry', async () => {
  const now = 1900000000, secret = generateSecretKey(), authoritySk = generateSecretKey()
  const node = readNodeRoom(signNodeRoom({ authoritySk, room: deriveRoom(secret).roomId, origin: 'https://node.example',
    serviceKey: getPublicKey(generateSecretKey()), now, endsAt: now + 600 }), now)!
  const keys = Array.from({ length: 8 }, () => generateSecretKey()), members = keys.map(getPublicKey).sort()
  const proposal = createRecapProposal({ room: node.room, authority: node.authority, serviceKey: node.serviceKey,
    members, binding: recapBinding(recapTicket(secret, 'call-a', 0)) }, authoritySk, now)
  let enabled = true, offers = 0
  const fetcher: typeof fetch = async url => {
    if (url === node.origin + '/node/v1/info') return enabled ? enabledInfo(node) : Response.json({})
    if (url === node.origin + '/node/v1/recap/view') return Response.json({ proposal })
    offers++
    throw Error('Reply lost')
  }
  const client = recapClient({ node, secret, participant: getPublicKey(generateSecretKey()), deviceSk: generateSecretKey(),
    phase: 'active', epochHint: 0, startsAt: now }, { now: () => now, current: () => true,
    call: 'call-a', epoch: 0, epochSecret: secret, fetcher, compose: vi.fn() })
  const signal = new AbortController().signal
  await client.view(signal)
  const file = new File([bytesToHex(keys[0])], 'enrolment.txt')
  const roster = JSON.stringify(nodeVeilRoster(node, { startsAt: now, members }))
  await expect(client.offer(proposal.id, roster, file, signal)).rejects.toThrow()
  expect(client.canRetry(proposal.id)).toBe(true)
  enabled = false
  await expect(client.retry(proposal.id, signal)).rejects.toThrow()
  expect(client.canRetry(proposal.id)).toBe(false)
  expect(offers).toBe(1)
})

it('checks the extra opt-in, keeps retries local to each choice and refuses swapped results and stale responses', async () => {
  const { collective } = await import('../../src/veil-requests.js')
  const now = 1900000000, secret = generateSecretKey(), authoritySk = generateSecretKey(), service = generateSecretKey()
  const node = readNodeRoom(signNodeRoom({ authoritySk, room: deriveRoom(secret).roomId, origin: 'https://node.example',
    serviceKey: getPublicKey(service), now, endsAt: now + 600 }), now)!
  const keys = Array.from({ length: 8 }, () => generateSecretKey()), members = keys.map(getPublicKey).sort()
  const state = { node, secret, deviceSk: generateSecretKey(), participant: getPublicKey(generateSecretKey()),
    phase: 'active' as const, startsAt: now, epochHint: 0 }
  const veil = { startsAt: now, members }, roster = JSON.stringify(nodeVeilRoster(node, veil))
  const context = { room: node.room, authority: node.authority, serviceKey: node.serviceKey, members,
    binding: recapBinding(collective.ticket(secret, 'call', 0)) }
  const signal = new AbortController().signal, offers: string[] = []
  let enabled = false, sent = 0, active = true, results = {}, handled = 0
  let proposal: Event
  const fetcher: typeof fetch = async (url, init) => {
    if (url === node.origin + '/node/v1/info') return Response.json({ ...await enabledInfo(node).json(), collectiveRequests: enabled })
    sent++
    const body = JSON.parse(String(init!.body))
    if (body.action === 'open') {
      proposal = collective.read(body.proposal, context, now)
      return Response.json({ id: proposal.id })
    }
    if (body.action === 'handle') {
      expect(body.id).toBe(collective.subject(proposal, 'break'))
      handled++
      active = false
      return Response.json({ id: body.id })
    }
    expect(body.ticket).toEqual(collective.ticket(secret, 'call', 0))
    if (body.envelope) {
      expect(body.id).toBe(collective.subject(proposal, 'break'))
      offers.push(String(init!.body))
      throw Error('lost')
    }
    return Response.json({ proposal, results })
  }
  const opts = { now: () => now, current: () => active, call: 'call', epoch: 0, epochSecret: secret, fetcher, compose: vi.fn(), collective: true }
  const host = recapClient({ ...state, authoritySk, veil }, opts)
  const guest = recapClient(state, opts)
  expect(await guest.view(signal)).toBe('unsupported')
  await expect(host.open(signal)).rejects.toThrow()
  expect(sent).toBe(0)
  enabled = true
  const opened = await host.open(signal)
  const { id } = opened
  expect(opened.phase).toBe('choose')
  expect(await guest.view(signal)).toMatchObject({ phase: 'choose' })
  const untouched = new File([bytesToHex(keys[0])], 'key')
  const read = vi.spyOn(untouched, 'text')
  await expect(guest.offer(id, roster, untouched, signal)).rejects.toThrow()
  expect(read).not.toHaveBeenCalled()
  expect(offers).toHaveLength(0)
  guest.choose(id, 'break')
  await expect(guest.offer(id, roster, new File([bytesToHex(keys[0])], 'key'), signal)).rejects.toThrow()
  guest.choose(id, 'recap')
  expect(guest.canRetry(id)).toBe(false)
  guest.choose(id, 'break')
  await expect(guest.retry(id, signal)).rejects.toThrow()
  expect(offers).toEqual([expect.any(String), offers[0]])
  const units = keys.slice(0, 3).map(key =>
    collective.open(collective.seal(proposal!, context, key, now, 'break').envelope, proposal!, members, service, 'break'))
  const proof = collective.sign(proposal!, members, units, service, now, 'break')
  results = { recap: { proof, handled: false } }
  await expect(host.view(signal)).rejects.toThrow()
  results = { break: { proof, handled: false } }
  expect(await guest.view(signal)).toMatchObject({ phase: 'verified', included: true, ready: ['break'] })
  for (const invalid of [{}, { other: { proof, handled: false } }, { break: { proof, handled: 0 } },
    { break: { proof: { ...proof, sig: '00'.repeat(64) }, handled: false } }]) {
    results = invalid
    await expect(guest.view(signal)).rejects.toThrow()
  }
  results = { break: { proof, handled: false } }
  const reopened = recapClient(state, opts)
  await reopened.view(signal)
  expect(reopened.choose(id, 'break')).toMatchObject({ phase: 'check-roster', ready: [] })
  expect(reopened.checkRoster(id, roster)).toMatchObject({ phase: 'verified', ready: ['break'] })
  expect(await host.view(signal)).toMatchObject({ phase: 'choose', ready: ['break'] })
  await expect(host.handle(id, 'recap', signal)).rejects.toThrow()
  host.choose(id, 'break')
  await expect(host.handle(id, 'break', signal)).rejects.toThrow()
  expect(handled).toBe(1)
  expect(opts.compose).not.toHaveBeenCalled()
})
