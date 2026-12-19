import { randomBytes } from 'node:crypto'
import { createReadStream, mkdirSync, readdirSync, rmSync, statSync, createWriteStream } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { MANIFESTS, UPDATE_KEYS, archiveUrl, boundedDigest, compareVersions, desktopUpdate, verifyManifest } from './update-manifest.mjs'
import { downloadVerified, readSmall } from './signed-fetch.mjs'

/**
 * The Mac's updates, without the version on the wire.
 *
 * Squirrel.Mac builds its zip download as a bare URL request, so a header set
 * with setFeedURL never reaches it and the system sends the bundle's own name
 * and version. So this process does the talking: it reads the signed manifest,
 * downloads the zip with the same checks the Windows and Linux updater makes
 * (size and SHA-256 from the signed manifest, redirects refused, no cookies,
 * the reduced User-Agent), and then serves Squirrel a feed and that one file
 * from a loopback server. Squirrel's own requests never leave the machine, and
 * Squirrel still checks the code signature of what it unpacks.
 */

const verifyFile = async (path, { bytes, sha256 }, open = createReadStream) => {
  const digest = boundedDigest(bytes)
  for await (const chunk of open(path)) digest.update(Buffer.from(chunk))
  const got = digest.finish()
  if (got.bytes !== bytes || got.sha256 !== sha256) throw new Error('the staged update does not match the signed manifest')
}

/** Close an unused server this long after it starts, whatever happens. */
const LIFETIME_MS = 15 * 60_000

/**
 * Serves one staged zip to Squirrel. Bound to 127.0.0.1 on an ephemeral port;
 * the only paths are `/<token>/feed.json` and `/<token>/<filename>` for a
 * random token, GET only, and only for a Host of 127.0.0.1:<port> (so a web
 * page cannot reach it by a name that resolves there). The file is checked
 * against the signed size and SHA-256 before the server starts and again
 * before each time it is sent. It closes once the zip has been sent, after
 * `LIFETIME_MS`, or when asked.
 */
export async function serveStagedUpdate({
  filePath, filename, version, bytes, sha256, notes = '', pubDate = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  makeServer = createServer, token = () => randomBytes(18).toString('base64url'),
  open = createReadStream, stat = statSync, lifetimeMs = LIFETIME_MS, setTimer = setTimeout, clearTimer = clearTimeout, log = () => {},
}) {
  if (!/^KithMoot-\d+\.\d+\.\d+-mac-arm64\.zip$/.test(filename)) throw new Error('not the Mac update archive')
  await verifyFile(filePath, { bytes, sha256 }, open)
  const secret = token()
  let origin
  let closed = false
  let served = false
  let timer
  const server = makeServer(async (request, response) => {
    const deny = () => { response.writeHead(404, { 'cache-control': 'no-store' }); response.end() }
    try {
      if (request.method !== 'GET' || request.headers.host !== origin) return deny()
      const path = (request.url ?? '').split('?')[0]
      if (path === `/${secret}/feed.json`) {
        const body = JSON.stringify({ url: `${baseUrl()}/${secret}/${filename}`, name: version, notes, pub_date: pubDate })
        response.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' })
        response.end(body)
        return
      }
      if (path === `/${secret}/${filename}`) {
        // Checked again here: nothing that changed the file since is sent.
        if (stat(filePath).size !== bytes) return deny()
        await verifyFile(filePath, { bytes, sha256 }, open)
        response.writeHead(200, { 'content-type': 'application/zip', 'content-length': bytes, 'cache-control': 'no-store' })
        // Sent means every byte was handed over: 'finish', or the client
        // closing once the whole file has gone to the response. A client that
        // stops at Content-Length may hang up before 'finish', and even before
        // the file stream reports its end. A download cut off before its last
        // chunk keeps the server.
        const file = open(filePath)
        let handed = 0
        const sent = () => { if (served) return; served = true; setImmediate(close) }
        response.on('finish', sent)
        response.on('close', () => { if (response.writableFinished || handed >= bytes) sent() })
        file.on('error', () => response.destroy()).pipe(response)
        file.on('data', chunk => { handed += chunk.length })
        return
      }
      deny()
    } catch (error) {
      log(error)
      if (!response.headersSent) deny(); else response.destroy()
    }
  })
  const baseUrl = () => `http://${origin}`
  function close() {
    if (closed) return
    closed = true
    clearTimer(timer)
    server.closeAllConnections?.()
    server.close()
  }
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen({ host: '127.0.0.1', port: 0 }, resolve) })
  const address = server.address()
  if (!address || typeof address === 'string' || address.address !== '127.0.0.1') { close(); throw new Error('the update server did not bind to loopback') }
  origin = `127.0.0.1:${address.port}`
  timer = setTimer(close, lifetimeMs)
  timer.unref?.()
  return Object.freeze({ feedUrl: `${baseUrl()}/${secret}/feed.json`, port: address.port, close, get closed() { return closed }, get served() { return served } })
}

/**
 * Reads the signed manifest, downloads the Mac zip it names, and serves it.
 * `stage({ readyVersion })` returns undefined when there is nothing newer
 * (than this copy, and than a version already staged), otherwise
 * `{ version, feedUrl, close, discard }`. A failed signature or digest
 * rejects with `unverified: true`.
 */
export function createMacStager({
  fetch, updatesDir, origin, arch, currentVersion, keys = UPDATE_KEYS, serve = serveStagedUpdate,
  fs = { mkdirSync, readdirSync, rmSync, createWriteStream }, log = () => {},
}) {
  const refuse = message => Object.assign(new Error(message), { unverified: true })
  return async function stage({ readyVersion } = {}) {
    const url = `${origin}/${MANIFESTS.desktop}`
    const [manifest, signature] = await Promise.all([readSmall(fetch, url), readSmall(fetch, `${url}.sig`)])
    if (!verifyManifest(MANIFESTS.desktop, manifest, signature, keys)) throw refuse('update manifest signature did not verify')
    const update = desktopUpdate(manifest, { currentVersion, platform: 'darwin', arch })
    if (!update) return undefined
    if (readyVersion && compareVersions(update.version, readyVersion) <= 0) return undefined
    fs.mkdirSync(updatesDir, { recursive: true })
    // One staged file at a time: nothing older is left behind.
    for (const name of fs.readdirSync(updatesDir)) fs.rmSync(join(updatesDir, name), { recursive: true, force: true })
    const filePath = join(updatesDir, update.filename)
    try {
      await downloadVerified(fetch, archiveUrl(origin, update.version, update.filename), filePath, update, fs)
    } catch (error) {
      if (/signed manifest|larger than/.test(error?.message ?? '')) throw Object.assign(error, { unverified: true })
      throw error
    }
    let feed
    try {
      feed = await serve({ filePath, filename: update.filename, version: update.version, bytes: update.bytes, sha256: update.sha256, log })
    } catch (error) { fs.rmSync(filePath, { force: true }); throw error }
    return { version: update.version, feedUrl: feed.feedUrl, close: feed.close, discard: () => { feed.close(); fs.rmSync(filePath, { force: true }) } }
  }
}
