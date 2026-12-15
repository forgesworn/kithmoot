import { describe, expect, it } from 'vitest'
import { verifyEvent } from 'nostr-tools/pure'
import { claimSpryPairing, newSpryKey, parseSpryOffer, parseSpryPairingLink, spryCredentials, spryEndpoint, spryHash, spryRequest,
  spryRegisterDevices, spryVouch, spryRemoveGrant, SpryRequestError, SHARED_RELAY_UNAVAILABLE, spryUnpair, spryRemovalRefusal, spryHoldsNoGrant,
  type SpryPairing } from './spry.js'
import { getPublicKey } from 'nostr-tools/pure'

const endpoint = 'https://relay.example:3744', code = 'a'.repeat(43)
describe('Spry operator access', () => {
  it('rejects private and malformed endpoints before a request', () => {
    for (const value of ['http://relay.example', 'https://127.0.0.1', 'https://10.0.0.1', 'https://[::1]', 'https://node.local',
      'https://user:secret@relay.example', 'https://relay.example/path', 'https://relay.example?secret=value', 'https://localhost.', 'https://node.local.']) expect(() => spryEndpoint(value)).toThrow()
  })
  it('projects only the room capability and bounds pairing lifetime', () => {
    expect(parseSpryOffer({ v: 1, endpoint, token: code, expiresAt: 12, roomKey: 'never copy', secretKey: 'never copy' }))
      .toEqual({ v: 1, endpoint, token: code, expiresAt: 12 })
    expect(parseSpryOffer({ v: 1, endpoint, token: 'bad', expiresAt: 12 })).toBeUndefined()
    const link = (expiresAt: number) => '#spry=' + btoa(JSON.stringify({ v: 1, endpoint, code, expiresAt })).replaceAll('=', '')
    expect(parseSpryPairingLink(link(300), 100).code).toBe(code)
    expect(() => parseSpryPairingLink(link(100), 100)).toThrow(/expired/)
    expect(() => parseSpryPairingLink(link(1000), 100)).toThrow(/expired/)
  })
  it('marks a republished copy with exactly relayed: true and reads anything else as unmarked', () => {
    const base = { v: 1, endpoint, token: code, expiresAt: 12 }
    expect(parseSpryOffer({ ...base, relayed: true })).toEqual({ ...base, relayed: true })
    for (const relayed of [false, 'true', 1, null, {}, []]) expect(parseSpryOffer({ ...base, relayed })).toEqual(base)
    expect(parseSpryOffer(base)).not.toHaveProperty('relayed')
  })
  it('signs the exact body and endpoint, without cookies, referrers or redirects', async () => {
    await spryRequest(endpoint, '/v1/credentials', { grant: code }, newSpryKey(), async (url, options) => {
      expect(url).toBe(endpoint + '/v1/credentials')
      expect(options).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store' })
      const event = JSON.parse(atob((options!.headers as Record<string, string>).Authorization.slice(6)))
      expect(verifyEvent(event)).toBe(true)
      expect(event.tags).toContainEqual(['payload', spryHash(String(options!.body))])
      expect(event.tags).toContainEqual(['u', String(url)])
      return Response.json({ ok: true })
    })
  })
  it('binds the claim response to the node and never exposes the pairing key', async () => {
    const pairing = await claimSpryPairing({ endpoint, code, expiresAt: Math.floor(Date.now() / 1000) + 100 }, async (_url, options) => {
      expect(String(options?.body)).not.toContain('secretKey')
      return Response.json({ version: 1, endpoint, id: code })
    })
    expect(pairing.secretKey).toHaveLength(64)
    await expect(claimSpryPairing({ endpoint, code, expiresAt: 100 }, async () => Response.json({ version: 1, endpoint: 'https://stranger.example', id: code }))).rejects.toThrow()
  })
  it('never hands credentials to an endpoint named by a malicious response', async () => {
    const now = Math.floor(Date.now() / 1000), offer = { v: 1 as const, endpoint, token: code, expiresAt: now + 300 }
    const response = { urls: ['turn:stranger.example:3478?transport=udp'], username: `${now + 200}:${'a'.repeat(24)}`, credential: 'a'.repeat(27) + '=', expiresAt: now + 200 }
    await expect(spryCredentials(offer, newSpryKey(), async () => Response.json(response))).rejects.toThrow(/Invalid/)
    const own: SpryPairing = { v: 1, endpoint, id: code, secretKey: newSpryKey() }
    await expect(spryCredentials({ ...offer, expiresAt: now - 1 }, newSpryKey(), fetch, own)).rejects.toThrow(/expired/)
    await expect(spryCredentials({ ...offer, expiresAt: now - 1 }, newSpryKey())).rejects.toThrow(SHARED_RELAY_UNAVAILABLE)
  })
  it('accepts configured TURN ports and the paired node’s TLS front door', async () => {
    const now = Math.floor(Date.now() / 1000)
    const offer = { v: 1 as const, endpoint, token: code, expiresAt: now + 300 }
    const key = newSpryKey()
    const credentials = (urls: string[]) => spryCredentials(offer, key, async () => Response.json({
      urls, username: `${now + 200}:${'a'.repeat(24)}`, credential: 'a'.repeat(27) + '=',
      expiresAt: now + 200, accessExpiresAt: now + 300,
    }))
    const sharedNode = [
      'turn:relay.example:3479?transport=udp',
      'turn:relay.example:3479?transport=tcp',
      'turns:turn.relay.example:443?transport=tcp',
    ]
    const standalone = [
      'turn:relay.example:3478?transport=udp',
      'turn:relay.example:3478?transport=tcp',
      'turns:relay.example:5349?transport=tcp',
      sharedNode[2]!,
    ]
    await expect(credentials(sharedNode)).resolves.toMatchObject({ urls: sharedNode })
    await expect(credentials(standalone)).resolves.toMatchObject({ urls: standalone })
    await expect(credentials([...standalone, standalone[0]!])).rejects.toThrow('Invalid Spry relay answer.')
    for (const url of [
      'turns:turn.stranger.example:443?transport=tcp',
      'turns:turn.relay.example:444?transport=tcp',
      'turn:turn.relay.example:443?transport=tcp',
      'turns:relay.example:5350?transport=udp',
      'turn:relay.example:65536?transport=tcp',
    ]) await expect(credentials([url])).rejects.toThrow('Invalid Spry relay answer.')
  })
  it('bounds hostile response bodies and sanitises failure text', async () => {
    await expect(spryRequest(endpoint, '/v1/credentials', {}, newSpryKey(), async () => new Response('a'.repeat(8193)))).rejects.toThrow(/couldn't connect/)
    await expect(spryRequest(endpoint, '/v1/credentials', {}, newSpryKey(), async () => { throw new Error('private-token-and-address') })).rejects.not.toThrow(/private-token/)
  })
})

describe('Spry refusal wording', () => {
  const now = () => Math.floor(Date.now() / 1000)
  const offer = () => ({ v: 1 as const, endpoint, token: code, expiresAt: now() + 3600 })
  const own: SpryPairing = { v: 1, endpoint, id: code, secretKey: '01'.repeat(32) }
  it('keeps the pairing hint for this device\'s own relay and carries the status', async () => {
    const error = await spryCredentials(offer(), newSpryKey(), async () => Response.json({ error: 'Call access has expired.' }, { status: 403 }), own).catch(e => e)
    expect(error).toBeInstanceOf(SpryRequestError)
    expect(error.status).toBe(403)
    expect(error.message).toMatch(/Check the pairing in Settings › Calls/)
  })
  it('gives a guest using another member\'s relay no pairing hint, refused or unreachable', async () => {
    for (const fetcher of [async () => Response.json({ error: 'Call access has expired.' }, { status: 403 }), async () => { throw new TypeError('offline') }] as (typeof fetch)[]) {
      const error = await spryCredentials(offer(), newSpryKey(), fetcher).catch(e => e)
      expect(error.message).toBe(SHARED_RELAY_UNAVAILABLE)
      expect(error.message).not.toMatch(/pairing|Connections/)
    }
    const other: SpryPairing = { ...own, endpoint: 'https://mine.example' }
    expect((await spryCredentials(offer(), newSpryKey(), async () => new Response('', { status: 503 }), other).catch(e => e)).message).toBe(SHARED_RELAY_UNAVAILABLE)
  })
  it('reports 0 for an unreachable node and the HTTP status otherwise', async () => {
    expect((await spryRequest(endpoint, '/v1/grants', {}, newSpryKey(), async () => { throw new TypeError('x') }).catch(e => e)).status).toBe(0)
    expect((await spryRequest(endpoint, '/v1/grants/devices', {}, newSpryKey(), async () => new Response('', { status: 404 })).catch(e => e)).status).toBe(404)
    expect((await spryRequest(endpoint, '/v1/grants/devices', {}, newSpryKey(), async () => new Response('', { status: 409 })).catch(e => e)).status).toBe(409)
  })
})

describe('room grant registration requests', () => {
  const pair: SpryPairing = { v: 1, endpoint, id: 'c'.repeat(43), secretKey: '02'.repeat(32) }
  const offer = { v: 1 as const, endpoint, token: code, expiresAt: Math.floor(Date.now() / 1000) + 3600 }
  const k1 = getPublicKey(new Uint8Array(32).fill(3)), k2 = getPublicKey(new Uint8Array(32).fill(4))
  const capture = (answer: object) => {
    const sent: { url: string; body: Record<string, unknown>; signer: string }[] = []
    const fetcher: typeof fetch = async (url, options) => {
      const event = JSON.parse(atob((options!.headers as Record<string, string>).Authorization.slice(6)))
      sent.push({ url: String(url), body: JSON.parse(String(options!.body)), signer: event.pubkey })
      return Response.json(answer)
    }
    return { sent, fetcher }
  }
  it('registers with the pairing key, in the exact wire shape', async () => {
    const { sent, fetcher } = capture({ v: 1, sealed: true, enforced: true, devices: 2 })
    expect(await spryRegisterDevices(pair, offer, { add: [k1, k2], seal: true }, 7, fetcher)).toEqual({ sealed: true, enforced: true, devices: 2 })
    expect(sent[0].url).toBe(endpoint + '/v1/grants/devices')
    expect(sent[0].body).toEqual({ v: 1, pairing: pair.id, grant: code, add: [k1, k2], remove: [], seal: true, revision: 7 })
    expect(sent[0].signer).toBe(getPublicKey(Uint8Array.from(Buffer.from(pair.secretKey, 'hex'))))
    await spryRegisterDevices(pair, offer, { remove: [k1] }, 8, fetcher)
    expect(sent[1].body).toEqual({ v: 1, pairing: pair.id, grant: code, add: [], remove: [k1], revision: 8 })
  })
  it('refuses malformed changes before any request', async () => {
    const { sent, fetcher } = capture({})
    for (const change of [{ add: [k1], remove: [k1] }, { add: ['A'.repeat(64)] }, { add: Array.from({ length: 33 }, (_, i) => getPublicKey(new Uint8Array(32).fill(i + 5))) }])
      await expect(spryRegisterDevices(pair, offer, change, 1, fetcher)).rejects.toThrow('Invalid Spry request.')
    await expect(spryRegisterDevices(pair, { ...offer, endpoint: 'https://other.example' }, { add: [k1] }, 1, fetcher)).rejects.toThrow('Invalid Spry request.')
    await expect(spryVouch(offer, newSpryKey(), [], fetcher)).rejects.toThrow('Invalid Spry request.')
    await expect(spryVouch(offer, newSpryKey(), [k1, k2, k1, k2, 'x'], fetcher)).rejects.toThrow('Invalid Spry request.')
    expect(sent).toEqual([])
  })
  it('refuses a malformed answer', async () => {
    await expect(spryRegisterDevices(pair, offer, { add: [k1] }, 1, capture({ v: 1, sealed: 'yes' }).fetcher)).rejects.toThrow('Invalid Spry answer.')
  })
  it('vouches with the member\'s own key, at most four keys', async () => {
    const { sent, fetcher } = capture({ v: 1, added: 1 })
    const member = newSpryKey()
    expect(await spryVouch(offer, member, [k1], fetcher)).toBe(1)
    expect(sent[0]).toEqual({ url: endpoint + '/v1/grants/vouch', body: { v: 1, grant: code, add: [k1] }, signer: getPublicKey(Uint8Array.from(Buffer.from(member, 'hex'))) })
  })
  it('removes a grant with the pairing key', async () => {
    const { sent, fetcher } = capture({ removed: true })
    expect(await spryRemoveGrant(pair, offer, fetcher)).toBe('removed')
    expect(sent[0]).toMatchObject({ url: endpoint + '/v1/grants/remove', body: { pairing: pair.id, grant: code } })
    await expect(spryRemoveGrant(pair, offer, capture({}).fetcher)).rejects.toThrow('Invalid Spry answer.')
  })
  it('removes a grant, reading pairing-unknown as none held and classifying the rest', async () => {
    const refuse = (status: number, body: string, type = 'application/json'): typeof fetch => async () => new Response(body, { status, headers: { 'content-type': type } })
    expect(await spryRemoveGrant(pair, offer, refuse(403, JSON.stringify({ error: 'Approval required.', code: 'pairing-unknown' })))).toBe('none-held')
    const kinds = async (fetcher: typeof fetch) => spryRemovalRefusal(await spryRemoveGrant(pair, offer, fetcher).catch(e => e))
    expect(await kinds(refuse(403, JSON.stringify({ error: 'Approval required.', code: 'grant-other-pairing' })))).toBe('verify')
    expect(await kinds(refuse(403, JSON.stringify({ error: 'Approval required.' }))), 'an old node: L1').toBe('verify')
    expect(await kinds(refuse(403, JSON.stringify({ error: 'Approval required.' }), 'text/html')), 'a proxy page is not the node').toBe('retry')
    expect(await kinds(refuse(403, JSON.stringify({ error: 'Approval required.' }), 'application/json; charset=utf-8')), 'only exactly application/json').toBe('retry')
    expect(await kinds(refuse(403, JSON.stringify({ error: 'Approval required.', pad: 'x'.repeat(600) }))), 'at most 512 bytes read').toBe('retry')
    expect(await kinds(refuse(403, JSON.stringify({ error: 'Something else.' })))).toBe('retry')
    expect(await kinds(refuse(429, JSON.stringify({ error: 'Approval required.' }))), 'L1 counts only in a 403').toBe('retry')
    expect(await kinds(refuse(404, '{}'))).toBe('unanswered')
    expect(await kinds(async () => Response.json({})), 'a 200 that does not say removed is a plain retry').toBe('retry')
    expect(await kinds(async () => { throw new TypeError('offline') })).toBe('unanswered')
  })
  it('reads only a node\'s own no-pairing and full answers to /v1/grants as holding no grant', async () => {
    const refused = async (status: number, body: object) => spryRequest(endpoint, '/v1/grants', {}, newSpryKey(), async () => Response.json(body, { status })).catch(e => e)
    expect(spryHoldsNoGrant(await refused(403, { error: 'x', code: 'pairing-unknown' }))).toBe(true)
    expect(spryHoldsNoGrant(await refused(403, { error: 'Spry is no longer paired. Pair it again.' }))).toBe(true)
    expect(spryHoldsNoGrant(await refused(429, { error: 'x', code: 'grants-full' }))).toBe(true)
    expect(spryHoldsNoGrant(await refused(429, { error: 'Spry is already helping too many calls.' }))).toBe(true)
    expect(spryHoldsNoGrant(await refused(429, { error: 'Too many requests' }))).toBe(false)
    expect(spryHoldsNoGrant(await refused(403, { error: 'Approval required.' }))).toBe(false)
    expect(spryHoldsNoGrant(new SpryRequestError(0))).toBe(false)
  })
  it('unpairs, reading a remove-self 403 as none held only for the node\'s own refusal', async () => {
    const { sent, fetcher } = capture({ removed: true })
    expect(await spryUnpair(pair, fetcher)).toBe('removed')
    expect(sent[0]).toMatchObject({ url: endpoint + '/v1/pairings/remove-self', body: { id: pair.id } })
    expect(await spryUnpair(pair, async () => Response.json({ error: 'Approval required.' }, { status: 403 }))).toBe('none-held')
    expect(await spryUnpair(pair, async () => Response.json({ error: 'x', code: 'pairing-unknown' }, { status: 403 }))).toBe('none-held')
    await expect(spryUnpair(pair, async () => Response.json({ error: 'This node is controlled by its keeper.' }, { status: 403 }))).rejects.toThrow()
    await expect(spryUnpair(pair, async () => new Response('Approval required.', { status: 403, headers: { 'content-type': 'text/html' } }))).rejects.toThrow()
    await expect(spryUnpair(pair, async () => { throw new TypeError('offline') })).rejects.toThrow()
  })
  it('allows only known paths', async () => {
    await expect(spryRequest(endpoint, '/v1/grants/other', {}, newSpryKey(), async () => Response.json({}))).rejects.toThrow('Invalid Spry request.')
  })
})
