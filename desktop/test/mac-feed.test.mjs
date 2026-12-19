import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { Readable } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMacStager, serveStagedUpdate } from '../mac-feed.mjs'
import { desktopUpdate, signedMessage } from '../update-manifest.mjs'

const key = createPrivateKey({ key: Buffer.from(`302e020100300506032b657004220420${'0c'.repeat(32)}`, 'hex'), format: 'der', type: 'pkcs8' })
const trusted = Buffer.from(createPublicKey(key).export({ format: 'jwk' }).x, 'base64url').toString('hex')
const zip = Buffer.from('PK pretend zip bytes '.repeat(500))
const sha256 = createHash('sha256').update(zip).digest('hex')
const filename = 'KithMoot-0.2.0-mac-arm64.zip'
const scratch = () => mkdtempSync(join(tmpdir(), 'kithmoot-mac-feed-'))

/** One raw GET, with a Host of our choosing. */
const get = (port, path, { host = `127.0.0.1:${port}`, method = 'GET' } = {}) => new Promise((resolve, reject) => {
  const req = request({ host: '127.0.0.1', port, path, method, headers: { host }, agent: false }, res => {
    const chunks = []
    res.on('data', chunk => chunks.push(chunk))
    res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks), headers: res.headers }))
  })
  req.on('error', reject)
  req.end()
})
const until = async (done, ms = 2000) => {
  const end = Date.now() + ms
  while (!done()) {
    if (Date.now() > end) return
    await new Promise(resolve => setImmediate(resolve))
  }
}
// Reads the whole body, then hangs up before the server can finish: what a
// client that stops at Content-Length may do.
const getAndHangUp = (port, path, length) => new Promise((resolve, reject) => {
  const req = request({ host: '127.0.0.1', port, path, headers: { host: `127.0.0.1:${port}` }, agent: false }, res => {
    let got = 0
    res.on('data', chunk => { got += chunk.length; if (got >= length) { res.socket.destroy(); resolve(got) } })
    res.on('end', () => resolve(got))
  })
  req.on('error', reject)
  req.end()
})
const refused = port => get(port, '/').then(() => false, error => /ECONNREFUSED|ECONNRESET/.test(error.code ?? error.message))

async function staged(dir, overrides = {}) {
  const filePath = join(dir, filename)
  writeFileSync(filePath, zip)
  return serveStagedUpdate({ filePath, filename, version: '0.2.0', bytes: zip.length, sha256, ...overrides })
}

test('the feed server binds to loopback only, on an ephemeral port, behind a random token', async () => {
  const dir = scratch()
  const feed = await staged(dir)
  try {
    const url = new URL(feed.feedUrl)
    assert.equal(url.hostname, '127.0.0.1')
    assert.ok(Number(url.port) > 0 && Number(url.port) === feed.port)
    assert.match(url.pathname, /^\/[A-Za-z0-9_-]{24}\/feed\.json$/)
    const second = await staged(scratch())
    assert.notEqual(new URL(second.feedUrl).pathname, url.pathname, 'a fresh token each time')
    assert.notEqual(second.port, feed.port)
    second.close()
  } finally { feed.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('it serves exactly two paths: the feed Squirrel reads and the zip the feed names', async () => {
  const dir = scratch()
  const feed = await staged(dir, { notes: 'Notes', pubDate: '2026-12-19T12:00:00Z' })
  try {
    const token = new URL(feed.feedUrl).pathname.split('/')[1]
    const reply = await get(feed.port, `/${token}/feed.json`)
    assert.equal(reply.status, 200)
    assert.equal(reply.headers['content-type'], 'application/json')
    assert.deepEqual(JSON.parse(reply.body), { url: `http://127.0.0.1:${feed.port}/${token}/${filename}`, name: '0.2.0', notes: 'Notes', pub_date: '2026-12-19T12:00:00Z' })
    // Everything else, however close, is a plain 404.
    for (const path of ['/', `/${token}/`, `/${token}/other.zip`, `/${token}/../feed.json`, `/wrong/feed.json`, `/wrong/${filename}`, `/${filename}`, `/${token}/feed.json/extra`, `/${token}/%2e%2e/${filename}`]) {
      assert.equal((await get(feed.port, path)).status, 404, path)
    }
    // Only GET.
    for (const method of ['POST', 'PUT', 'DELETE', 'HEAD']) assert.equal((await get(feed.port, `/${token}/feed.json`, { method })).status, 404, method)
    // Not by any other name for this address (a web page cannot reach it by DNS).
    for (const host of ['evil.example', `localhost:${feed.port}`, `127.0.0.1`, `127.0.0.1:${feed.port + 1}`]) assert.equal((await get(feed.port, `/${token}/feed.json`, { host })).status, 404, host)
    const file = await get(feed.port, `/${token}/${filename}`)
    assert.equal(file.status, 200)
    assert.equal(file.headers['content-type'], 'application/zip')
    assert.deepEqual(file.body, zip)
  } finally { feed.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('it closes itself once the zip has been sent, and serves nothing after', async () => {
  const dir = scratch()
  const feed = await staged(dir)
  try {
    const token = new URL(feed.feedUrl).pathname.split('/')[1]
    assert.equal(feed.served, false)
    await get(feed.port, `/${token}/${filename}`)
    await until(() => feed.closed)
    assert.equal(feed.closed, true)
    assert.equal(feed.served, true)
    assert.equal(await refused(feed.port), true)
  } finally { feed.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('a client that hangs up on the last byte still counts as served, and the server closes', async () => {
  const dir = scratch()
  const feed = await staged(dir)
  try {
    const token = new URL(feed.feedUrl).pathname.split('/')[1]
    assert.equal(await getAndHangUp(feed.port, `/${token}/${filename}`, zip.length), zip.length)
    await until(() => feed.closed)
    assert.equal(feed.served, true)
    assert.equal(feed.closed, true)
    assert.equal(await refused(feed.port), true)
  } finally { feed.close(); rmSync(dir, { recursive: true, force: true }) }
})

// Every byte at once, then the end of the file only later: the client has the
// whole zip and hangs up before the server's file stream reports its end.
const lateEnd = path => {
  const stream = new Readable({ read() {} })
  stream.push(readFileSync(path))
  setTimeout(() => stream.push(null), 150)
  return stream
}

test('a client that has every byte and hangs up before the file ends still counts as served', async () => {
  const dir = scratch()
  const feed = await staged(dir, { open: lateEnd })
  try {
    const token = new URL(feed.feedUrl).pathname.split('/')[1]
    const reply = await get(feed.port, `/${token}/${filename}`)
    assert.equal(reply.status, 200)
    assert.deepEqual(reply.body, zip)
    await until(() => feed.closed, 1000)
    assert.equal(feed.closed, true)
    assert.equal(feed.served, true)
  } finally { feed.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('a download cut off before its last bytes keeps the server', async () => {
  const dir = scratch()
  const half = Math.floor(zip.length / 2)
  // The second half never comes: the client gives up after the first.
  const stalls = path => {
    const stream = new Readable({ read() {} })
    stream.push(readFileSync(path).subarray(0, half))
    return stream
  }
  // Opened to check the file at start, again before sending, then to send.
  let opens = 0
  const feed = await staged(dir, { open: path => (++opens >= 3 ? stalls(path) : Readable.from([readFileSync(path)])) })
  try {
    const token = new URL(feed.feedUrl).pathname.split('/')[1]
    assert.equal(await getAndHangUp(feed.port, `/${token}/${filename}`, half), half)
    await until(() => feed.closed, 200)
    assert.equal(feed.served, false)
    assert.equal(feed.closed, false)
  } finally { feed.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('close is idempotent and ends everything; an unused server closes by itself', async () => {
  const dir = scratch()
  const feed = await staged(dir)
  const token = new URL(feed.feedUrl).pathname.split('/')[1]
  feed.close(); feed.close()
  assert.equal(feed.closed, true)
  assert.equal(await refused(feed.port), true)
  assert.equal(await get(feed.port, `/${token}/feed.json`).then(() => 'answered', () => 'refused'), 'refused')
  let fire
  const lone = await staged(dir, { setTimer: callback => { fire = callback; return { unref() {} } }, clearTimer: () => {} })
  assert.equal(lone.closed, false)
  fire()
  assert.equal(lone.closed, true)
  rmSync(dir, { recursive: true, force: true })
})

test('a file that does not match the signed size or digest is never served', async () => {
  const dir = scratch()
  const filePath = join(dir, filename)
  writeFileSync(filePath, zip)
  await assert.rejects(serveStagedUpdate({ filePath, filename, version: '0.2.0', bytes: zip.length, sha256: 'f'.repeat(64) }), /does not match/)
  await assert.rejects(serveStagedUpdate({ filePath, filename, version: '0.2.0', bytes: zip.length - 1, sha256 }), /larger|does not match/)
  await assert.rejects(serveStagedUpdate({ filePath, filename, version: '0.2.0', bytes: zip.length + 1, sha256 }), /does not match/)
  await assert.rejects(serveStagedUpdate({ filePath, filename: '../evil.zip', version: '0.2.0', bytes: zip.length, sha256 }), /Mac update archive/)
  await assert.rejects(serveStagedUpdate({ filePath, filename: 'KithMoot-0.2.0-windows-x64.zip', version: '0.2.0', bytes: zip.length, sha256 }), /Mac update archive/)
  // Changed on disk after the server started: refused when asked for.
  const feed = await serveStagedUpdate({ filePath, filename, version: '0.2.0', bytes: zip.length, sha256 })
  try {
    const token = new URL(feed.feedUrl).pathname.split('/')[1]
    const altered = Buffer.from(zip); altered[10] ^= 1
    writeFileSync(filePath, altered)
    assert.equal((await get(feed.port, `/${token}/${filename}`)).status, 404)
    writeFileSync(filePath, Buffer.concat([zip, Buffer.from('x')]))
    assert.equal((await get(feed.port, `/${token}/${filename}`)).status, 404)
    assert.equal(feed.served, false)
  } finally { feed.close(); rmSync(dir, { recursive: true, force: true }) }
})

// ---- choosing and fetching the zip ----

const origin = 'https://updates.test'
const manifestFor = (version, files) => Buffer.from(JSON.stringify({ version, channel: 'preview', published: '2026-12-19T12:00:00Z', applyWhenIdle: true, files }))
const macFile = (version, extra = {}) => ({ filename: `KithMoot-${version}-mac-arm64.zip`, bytes: zip.length, sha256, version, ...extra })
const windowsFile = version => ({ filename: `KithMoot-${version}-windows-x64.zip`, bytes: 10, sha256: 'a'.repeat(64), version })

test('the Mac manifest selection takes the arm64 zip of a newer release and nothing else', () => {
  const m = manifestFor('0.2.0', [windowsFile('0.2.0'), macFile('0.2.0')])
  assert.deepEqual(desktopUpdate(m, { currentVersion: '0.1.279', platform: 'darwin', arch: 'arm64' }), { version: '0.2.0', filename, sha256, bytes: zip.length })
  assert.equal(desktopUpdate(m, { currentVersion: '0.2.0', platform: 'darwin', arch: 'arm64' }), undefined, 'same version')
  assert.equal(desktopUpdate(m, { currentVersion: '0.3.0', platform: 'darwin', arch: 'arm64' }), undefined, 'never backwards')
  assert.equal(desktopUpdate(m, { currentVersion: '0.1.0', platform: 'darwin', arch: 'x64' }), undefined, 'Intel Macs have no build')
  assert.equal(desktopUpdate(manifestFor('0.2.0', [windowsFile('0.2.0')]), { currentVersion: '0.1.0', platform: 'darwin', arch: 'arm64' }), undefined, 'no Mac file in the release')
  for (const change of [{ sha256: 'A'.repeat(64) }, { bytes: 0 }, { bytes: 2 ** 40 }, { version: '0.1.9' }]) {
    assert.throws(() => desktopUpdate(manifestFor('0.2.0', [macFile('0.2.0', change)]), { currentVersion: '0.1.0', platform: 'darwin', arch: 'arm64' }), /malformed/)
  }
})

function world(manifest, { zipBody = zip, signWith = key, seen = [], zipStatus = 200 } = {}) {
  const sig = `${sign(null, signedMessage('downloads/release.json', manifest), signWith).toString('base64')}\n`
  const routes = {
    [`${origin}/downloads/release.json`]: manifest,
    [`${origin}/downloads/release.json.sig`]: sig,
    [`${origin}/apk/desktop/0.2.0/${filename}`]: zipBody,
    [`${origin}/apk/desktop/0.3.0/KithMoot-0.3.0-mac-arm64.zip`]: zipBody,
  }
  return async (url, options) => {
    seen.push({ url, options })
    const body = routes[url]
    if (body === undefined) return new Response('missing', { status: 404 })
    return new Response(body, { status: url.endsWith('.zip') ? zipStatus : 200 })
  }
}

test('staging fetches only signed, bounded, non-redirecting requests and serves the verified zip from loopback', async () => {
  const dir = scratch()
  const seen = []
  try {
    const stage = createMacStager({ fetch: world(manifestFor('0.2.0', [macFile('0.2.0')]), { seen }), updatesDir: dir, origin, arch: 'arm64', currentVersion: '0.1.279', keys: [trusted] })
    const next = await stage()
    assert.equal(next.version, '0.2.0')
    assert.equal(new URL(next.feedUrl).hostname, '127.0.0.1')
    assert.deepEqual(seen.map(entry => entry.url), [`${origin}/downloads/release.json`, `${origin}/downloads/release.json.sig`, `${origin}/apk/desktop/0.2.0/${filename}`])
    for (const { options } of seen) assert.deepEqual(options, { cache: 'no-store', redirect: 'error', credentials: 'omit' })
    assert.ok(existsSync(join(dir, filename)))
    const token = new URL(next.feedUrl).pathname.split('/')[1]
    assert.deepEqual((await get(Number(new URL(next.feedUrl).port), `/${token}/${filename}`)).body, zip)
    await new Promise(resolve => setTimeout(resolve, 50))
    next.discard()
    assert.equal(existsSync(join(dir, filename)), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('nothing newer, or nothing newer than what is already ready, stages nothing', async () => {
  const dir = scratch()
  try {
    const same = createMacStager({ fetch: world(manifestFor('0.2.0', [macFile('0.2.0')])), updatesDir: dir, origin, arch: 'arm64', currentVersion: '0.2.0', keys: [trusted] })
    assert.equal(await same(), undefined)
    const ready = createMacStager({ fetch: world(manifestFor('0.2.0', [macFile('0.2.0')])), updatesDir: dir, origin, arch: 'arm64', currentVersion: '0.1.0', keys: [trusted] })
    assert.equal(await ready({ readyVersion: '0.2.0' }), undefined)
    assert.deepEqual(readdirSync(dir), [])
    // A newer release replaces the staged one, and the older file goes.
    writeFileSync(join(dir, 'KithMoot-0.2.0-mac-arm64.zip'), 'old')
    const newer = createMacStager({ fetch: world(manifestFor('0.3.0', [macFile('0.3.0')])), updatesDir: dir, origin, arch: 'arm64', currentVersion: '0.1.0', keys: [trusted] })
    const next = await newer({ readyVersion: '0.2.0' })
    assert.equal(next.version, '0.3.0')
    assert.deepEqual(readdirSync(dir), ['KithMoot-0.3.0-mac-arm64.zip'])
    next.discard()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a bad signature, a wrong digest or a wrong size is refused as unverified and leaves nothing behind', async () => {
  const dir = scratch()
  try {
    const other = createPrivateKey({ key: Buffer.from(`302e020100300506032b657004220420${'0d'.repeat(32)}`, 'hex'), format: 'der', type: 'pkcs8' })
    const manifest = manifestFor('0.2.0', [macFile('0.2.0')])
    const forged = createMacStager({ fetch: world(manifest, { signWith: other }), updatesDir: dir, origin, arch: 'arm64', currentVersion: '0.1.0', keys: [trusted] })
    await assert.rejects(forged(), error => error.unverified === true && /signature/.test(error.message))
    const tampered = createMacStager({ fetch: world(manifest, { zipBody: Buffer.concat([zip.subarray(0, 100), Buffer.from('X'), zip.subarray(101)]) }), updatesDir: dir, origin, arch: 'arm64', currentVersion: '0.1.0', keys: [trusted] })
    await assert.rejects(tampered(), error => error.unverified === true)
    const long = createMacStager({ fetch: world(manifest, { zipBody: Buffer.concat([zip, Buffer.from('more')]) }), updatesDir: dir, origin, arch: 'arm64', currentVersion: '0.1.0', keys: [trusted] })
    await assert.rejects(long(), error => error.unverified === true)
    const short = createMacStager({ fetch: world(manifest, { zipBody: zip.subarray(0, 50) }), updatesDir: dir, origin, arch: 'arm64', currentVersion: '0.1.0', keys: [trusted] })
    await assert.rejects(short(), error => error.unverified === true)
    assert.deepEqual(readdirSync(dir), [])
    // A server error is a failure to try again, not a verification failure.
    const down = createMacStager({ fetch: world(manifest, { zipStatus: 503 }), updatesDir: dir, origin, arch: 'arm64', currentVersion: '0.1.0', keys: [trusted] })
    await assert.rejects(down(), error => error.unverified !== true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
