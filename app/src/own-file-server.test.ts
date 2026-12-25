import { describe, expect, it } from 'vitest'
import { getPublicKey, verifyEvent, type Event } from 'nostr-tools/pure'
import { FILE_GRANT_BYTES, FILE_KEY, checkFileServer, fileAddressProblem, fileGrantLine, fileKey, savedFileKey } from './own-file-server.js'

const ORIGIN = 'https://files.example.net', NOW = 1_800_000_000

function store(seed: Record<string, string> = {}) {
  const held = new Map(Object.entries(seed))
  return { held, getItem: (k: string) => held.get(k) ?? null, setItem: (k: string, v: string) => { held.set(k, v) } }
}

/** A server that answers by who signed. Records what it was asked. */
function server(answer: (pubkey: string) => number | 'no-answer', read: number | 'no-answer' = 404) {
  const asked: { method: string; url: string; headers: Record<string, string>; event?: Event }[] = []
  const reply = (status: number | 'no-answer'): Response => {
    if (status === 'no-answer') throw new TypeError('Failed to fetch')
    return new Response(null, { status })
  }
  const fetch = (async (input: string, init: RequestInit) => {
    const headers = { ...init.headers as Record<string, string> }
    const event = headers.Authorization ? JSON.parse(Buffer.from(headers.Authorization.slice(6), 'base64').toString()) as Event : undefined
    asked.push({ method: init.method!, url: input, headers, ...(event ? { event } : {}) })
    return event ? reply(answer(event.pubkey)) : reply(read)
  }) as unknown as typeof globalThis.fetch
  return { asked, fetch }
}

describe('this device’s file key', () => {
  it('is made once, on first need, and read back', () => {
    const s = store()
    expect(savedFileKey(s)).toBeUndefined()
    expect(s.held.size).toBe(0)
    const made = fileKey(s)
    expect(s.held.get(FILE_KEY)).toMatch(/^[0-9a-f]{64}$/)
    expect(fileKey(s)).toEqual(made)
    expect(savedFileKey(s)).toEqual(made)
  })
  it('is not read from anything else kept under its name', () => {
    expect(savedFileKey(store({ [FILE_KEY]: 'not a key' }))).toBeUndefined()
  })
  it('throws rather than offer a key that could not be kept', () => {
    expect(() => fileKey({ getItem: () => null, setItem: () => { throw new Error('QuotaExceededError') } })).toThrow()
  })
  it('gives Wildbloom Node’s friend grant: public key, bytes and an end a year away', () => {
    const key = fileKey(store())
    expect(fileGrantLine(key, NOW)).toBe(`${getPublicKey(key)}:${FILE_GRANT_BYTES}:${NOW + 31_536_000}`)
    expect(fileGrantLine(key, NOW)).toMatch(/^[0-9a-f]{64}:5368709120:\d{10}$/)
  })
})

describe('an address files cannot go to', () => {
  it.each([
    ['http://abcdefgh.onion', 'Tor'], ['https://abcdefgh.onion/', 'Tor'],
    ['http://127.0.0.1:3742', 'only works on this computer'], ['http://localhost:3742/', 'only works on this computer'], ['http://[::1]:3742', 'only works on this computer'],
    ['http://files.example', 'starts with https://'], ['files.example', 'starts with https://'], ['', 'starts with https://'],
  ])('%s: %s', (address, words) => { expect(fileAddressProblem(address)).toContain(words) })
})

describe('asking a server whether it takes this device’s files', () => {
  const key = fileKey(store()), pub = getPublicKey(key)
  const check = (s: ReturnType<typeof server>, withKey = true) => checkFileServer(ORIGIN, { fetch: s.fetch, now: () => NOW, ...(withKey ? { fileKey: key } : {}) })

  it('never shows the file key to a server that takes files from anybody', async () => {
    const s = server(() => 200)
    expect(await check(s)).toBe('any-key')
    expect(s.asked).toHaveLength(1)
    expect(s.asked[0]!.event!.pubkey).not.toBe(pub)
  })
  it('knows a server that let this device in from one that refuses it', async () => {
    const letIn = server(p => p === pub ? 200 : 401)
    expect(await check(letIn)).toBe('file-key')
    expect(letIn.asked.map(a => a.event!.pubkey === pub)).toEqual([false, true])
    expect(await check(server(() => 403))).toBe('not-let-in')
  })
  it('does not ask twice before a file key exists', async () => {
    const s = server(() => 401)
    expect(await check(s, false)).toBe('not-let-in')
    expect(s.asked).toHaveLength(1)
  })
  it('asks about KithMoot’s own file type, signed for that server and that hash, and sends no body', async () => {
    const s = server(() => 200)
    await check(s)
    const { method, url, headers, event } = s.asked[0]!
    expect([method, url]).toEqual(['HEAD', `${ORIGIN}/upload`])
    expect(headers).toMatchObject({ 'X-Content-Type': 'application/vnd.forgesworn.encrypted', 'X-Content-Length': '4096' })
    expect(verifyEvent(event!)).toBe(true)
    expect(event!.tags).toContainEqual(['x', headers['X-SHA-256']])
    expect(event!.tags).toContainEqual(['server', 'files.example.net'])
  })
  it.each([[415, 'wrong-type'], [404, 'unchecked'], [405, 'unchecked'], [501, 'unchecked'], [400, 'unchecked'], [500, 'trouble'], [502, 'trouble']])('reads %i as %s', async (status, result) => {
    expect(await check(server(() => status as number))).toBe(result)
  })
  it('does not call a server missing when only the check’s headers are refused across origins', async () => {
    expect(await check(server(() => 'no-answer', 404))).toBe('unchecked')
    expect(await check(server(() => 'no-answer', 'no-answer'))).toBe('unreachable')
  })
  it('stops when told to, without a second request', async () => {
    const stop = new AbortController()
    let requests = 0
    const fetch = (async () => { requests++; stop.abort(); throw new DOMException('Aborted', 'AbortError') }) as unknown as typeof globalThis.fetch
    await expect(checkFileServer(ORIGIN, { fetch, now: () => NOW, signal: stop.signal })).rejects.toThrow('Aborted')
    expect(requests).toBe(1)
  })
})
