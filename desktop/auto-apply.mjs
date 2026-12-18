import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { MANIFESTS, UPDATE_KEYS, compareVersions, manifestPolicy, mayApplyAutomatically, verifyManifest } from './update-manifest.mjs'

/**
 * Whether the desktop app may apply a ready update without being asked, and
 * what it must put back afterwards. The page says whether the person is
 * idle (app/src/auto-update.ts); this is the main process's own decision,
 * from facts the page cannot be trusted with: the window, the call relay and
 * the signed manifest as it stands right now.
 */

const MAX_MANIFEST_BYTES = 64 * 1024
const FETCH_OPTIONS = Object.freeze({ cache: 'no-store', redirect: 'error', credentials: 'omit' })

/** A bounded read of a small signed file. */
async function small(fetch, url) {
  const response = await fetch(url, FETCH_OPTIONS)
  if (!response.ok || !response.body) throw new Error(`${url} answered ${response.status}`)
  const chunks = []
  let total = 0
  for await (const chunk of response.body) {
    total += chunk.length
    if (total > MAX_MANIFEST_BYTES) throw new Error('manifest is too large')
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

/**
 * Fetches the signed desktop manifest and reads its apply policy, or returns
 * undefined when anything is wrong: unreachable, unsigned, not JSON. The
 * result names the release the manifest offers, so a caller can insist it is
 * the very release that is staged.
 */
export function createPolicyReader({ fetch, origin, keys = UPDATE_KEYS }) {
  return async function read() {
    try {
      const url = `${origin}/${MANIFESTS.desktop}`
      const [bytes, signature] = await Promise.all([small(fetch, url), small(fetch, `${url}.sig`)])
      if (!verifyManifest(MANIFESTS.desktop, bytes, signature, keys)) return undefined
      const { version } = JSON.parse(bytes.toString('utf8'))
      if (typeof version !== 'string') return undefined
      compareVersions(version, '0.0.0')
      return { version, ...manifestPolicy(bytes) }
    } catch { return undefined }
  }
}

/** The relay is stopped or cannot run here. A relay that is running, starting
 *  or stopping holds the update whatever its allocations say, so an automatic
 *  update never stops a relay. Any status not listed counts as busy. */
const RELAY_STOPPED = new Set(['off', 'failed', 'cannot-host'])
export function relayIdle(relay) {
  if (!relay || relay.available === false) return true
  return RELAY_STOPPED.has(relay.status)
}

/**
 * The decision, as a plain function. `facts` are read by the caller at the
 * moment of asking:
 *   platform, staged (the ready version), policy (the signed manifest just
 *   fetched, or undefined), now, relay (hosting.state()), callActive,
 *   suspended, quitting, window ({ exists, visible, focused }),
 *   attempted (a Set of versions already tried this launch).
 * Returns { ok: true, restore } or { ok: false, reason }.
 */
export function decideAutomaticApply(facts) {
  const no = reason => ({ ok: false, reason })
  const { platform, staged, policy, now, relay, callActive, suspended, quitting, window, attempted } = facts
  // The Mac's updater cannot yet keep a version off the wire when it fetches
  // the zip: it stays on the notice.
  if (platform === 'darwin') return no('mac-notice-only')
  if (typeof staged !== 'string' || !staged) return no('nothing-staged')
  if (attempted?.has(staged)) return no('already-attempted')
  if (!policy || policy.version !== staged) return no('manifest-does-not-name-staged')
  if (!mayApplyAutomatically({ applyWhenIdle: policy.applyWhenIdle, publishedMs: policy.publishedMs }, now)) return no('manifest-does-not-allow')
  if (callActive) return no('call')
  if (suspended || quitting) return no('closing')
  if (!window?.exists) return no('no-window')
  // Hidden in the tray and idle is fine. Visible but not in front: wait.
  if (window.visible && !window.focused) return no('visible-not-focused')
  if (!relayIdle(relay)) return no('relay-busy')
  return { ok: true, restore: { visible: window.visible, hosting: relay?.wanted === true } }
}

const MARKER_MAX_AGE_MS = 15 * 60_000

/** What to put back after the relaunch. Written just before the restart. */
export function writeRestoreMarker(file, { version, visible, hosting }, now = Date.now()) {
  writeFileSync(file, JSON.stringify({ v: 1, version, visible: visible === true, hosting: hosting === true, at: now }), { mode: 0o600 })
}

export function clearRestoreMarker(file) {
  try { unlinkSync(file) } catch { /* nothing to clear */ }
}

/** Reads and deletes the marker. Undefined when there is none, it is stale
 *  or it is malformed. Whether or not the new version came up (a failed swap
 *  relaunches the old copy), what the person had is put back. */
export function consumeRestoreMarker(file, { now = Date.now() } = {}) {
  let marker
  try { marker = JSON.parse(readFileSync(file, 'utf8')) } catch { return undefined } finally { clearRestoreMarker(file) }
  if (marker?.v !== 1 || typeof marker.version !== 'string' || typeof marker.at !== 'number') return undefined
  if (typeof marker.visible !== 'boolean' || typeof marker.hosting !== 'boolean') return undefined
  if (now - marker.at > MARKER_MAX_AGE_MS || marker.at > now + 60_000) return undefined
  return { visible: marker.visible, hosting: marker.hosting }
}
