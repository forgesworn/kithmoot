import { createWriteStream, rmSync } from 'node:fs'
import { boundedDigest } from './update-manifest.mjs'

/** Every request: no cache validators, no cookies, and a redirect is an
 *  error, because the signed manifest names exactly what to fetch. */
export const ARCHIVE_FETCH_OPTIONS = Object.freeze({ cache: 'no-store', redirect: 'error', credentials: 'omit' })
export const MAX_MANIFEST_BYTES = 64 * 1024

/** A small file, counted as it arrives: a server answering with gigabytes must
 *  not get them all held in memory before anything checks the size. */
export async function readSmall(fetch, url, limit = MAX_MANIFEST_BYTES) {
  const response = await fetch(url, ARCHIVE_FETCH_OPTIONS)
  if (!response.ok || !response.body) throw new Error(`${url} answered ${response.status}`)
  const chunks = []
  let total = 0
  for await (const chunk of response.body) {
    total += chunk.length
    if (total > limit) throw new Error('manifest is too large')
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

/** Streams `url` to `path`, refusing anything that is not exactly `bytes`
 *  long with SHA-256 `sha256`. Deletes what it wrote on any failure. */
export async function downloadVerified(fetch, url, path, { bytes, sha256 }, fs = { createWriteStream, rmSync }) {
  const response = await fetch(url, ARCHIVE_FETCH_OPTIONS)
  if (!response.ok || !response.body) throw new Error(`${url} answered ${response.status}`)
  const digest = boundedDigest(bytes)
  const out = fs.createWriteStream(path, { mode: 0o600 })
  const closed = new Promise((resolve, reject) => { out.on('close', resolve); out.on('error', reject) })
  try {
    for await (const chunk of response.body) {
      const buffer = Buffer.from(chunk)
      digest.update(buffer)
      if (!out.write(buffer)) await new Promise(resolve => out.once('drain', resolve))
    }
    out.end()
    await closed
    const got = digest.finish()
    if (got.bytes !== bytes || got.sha256 !== sha256) throw new Error('download does not match the signed manifest')
  } catch (error) {
    out.destroy()
    await closed.catch(() => {})
    fs.rmSync(path, { force: true })
    throw error
  }
}
