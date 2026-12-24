#!/usr/bin/env node
// Do the public file servers KithMoot offers still take what KithMoot sends?
//
// For each one: upload a small random envelope exactly as the app does, fetch
// it back by hash as a browser on another origin would, delete it, and see
// that it is gone. Each run uses a new key, so it leaves nothing behind that
// belongs to anyone. blossom.yakihonne.com began refusing encrypted files
// some time after 20 October 2026, and people found out first.
//
// Run `npm run build:context` first.
//
//   node scripts/check-public-file-servers.mjs            every listed server
//   node scripts/check-public-file-servers.mjs https://…  a server to consider
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure'
import { buildDeleteAuthorisation, encodeBlossomAuthorisation, encryptEnvelopeBlob, sha256Hex, uploadEnvelopeBlob } from '../packages/context/dist/blossom.js'
import { PUBLIC_FILE_SERVERS } from '../app/src/public-file-servers.ts'

const ORIGIN = 'https://kithmoot.app'
const TRIES = 3
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const within = () => AbortSignal.timeout(30_000)

function readable(response, what) {
  const allowed = response.headers.get('access-control-allow-origin')
  if (allowed !== '*' && allowed !== ORIGIN) throw new Error(`${what}: a browser may not read the answer (no CORS)`)
}

async function preflight(url, method, headers) {
  const response = await fetch(url, { method: 'OPTIONS', signal: within(), headers: { Origin: ORIGIN, 'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': headers.join(',') } })
  if (!response.ok) throw new Error(`${method} preflight answered ${response.status}`)
  readable(response, `${method} preflight`)
  const list = name => (response.headers.get(name) ?? '').toLowerCase().split(',').map(value => value.trim())
  // The wildcard never covers Authorization, which has to be named.
  const allowed = list('access-control-allow-headers')
  const missing = headers.filter(header => !allowed.includes(header) && (header === 'authorization' || !allowed.includes('*')))
  if (missing.length) throw new Error(`${method} preflight does not allow ${missing.join(', ')}`)
  const methods = list('access-control-allow-methods')
  if (!methods.includes(method.toLowerCase()) && !methods.includes('*')) throw new Error(`${method} preflight does not allow ${method}`)
}

async function roundTrip(origin) {
  const key = generateSecretKey()
  const sign = template => finalizeEvent(template, key)
  const { envelope, sha256 } = await encryptEnvelopeBlob(new Blob([crypto.getRandomValues(new Uint8Array(4096))]), { name: 'check.bin', type: 'application/octet-stream' })
  await preflight(`${origin}/upload`, 'PUT', ['authorization', 'content-type', 'x-sha-256'])
  await uploadEnvelopeBlob(origin, envelope, sha256, {
    sign, signal: within(),
    fetch: async (url, init) => {
      const response = await fetch(url, { ...init, headers: { ...init.headers, Origin: ORIGIN } })
      if (response.ok) readable(response, 'upload')
      return response
    },
  })
  const url = `${origin}/${sha256}`
  let failure
  try {
    const got = await fetch(url, { headers: { Origin: ORIGIN }, signal: within() })
    if (got.status !== 200) throw new Error(`fetch answered ${got.status}`)
    readable(got, 'fetch')
    if (sha256Hex(new Uint8Array(await got.arrayBuffer())) !== sha256) throw new Error('fetch gave back different bytes')
  } catch (error) { failure = error }
  // Deleted whatever the fetch said, so a failed check leaves nothing there.
  await preflight(url, 'DELETE', ['authorization'])
  const removed = await fetch(url, { method: 'DELETE', signal: within(), headers: { Origin: ORIGIN, Authorization: encodeBlossomAuthorisation(sign(buildDeleteAuthorisation(sha256, origin))) } })
  if (!removed.ok) throw new Error(`delete answered ${removed.status}`)
  if (failure) throw failure
  const after = await fetch(`${url}?after=${Date.now()}`, { signal: within() })
  await after.body?.cancel()
  if (after.status !== 404 && after.status !== 410) throw new Error(`still there after the delete (${after.status})`)
}

async function check(origin) {
  let reason = ''
  // One bad moment on somebody else's server is not news.
  for (let attempt = 1; attempt <= TRIES; attempt++) {
    try { await roundTrip(origin); return true } catch (error) { reason = error instanceof Error ? error.message : String(error) }
    if (attempt < TRIES) await wait(attempt * 5_000)
  }
  console.error(`FAIL ${origin}: ${reason}`)
  return false
}

const asked = process.argv.slice(2).map(value => new URL(value).origin)
const origins = asked.length ? asked : PUBLIC_FILE_SERVERS.map(server => server.origin)
const results = await Promise.all(origins.map(async origin => {
  const ok = await check(origin)
  if (ok) console.log(`ok   ${origin}`)
  return ok
}))
if (results.includes(false)) {
  console.error('\nA server that keeps failing should come off the list in app/src/public-file-servers.ts, and off Android’s MediaStorageChoice.kt.')
  process.exitCode = 1
}
