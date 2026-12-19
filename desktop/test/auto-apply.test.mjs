import test from 'node:test'
import assert from 'node:assert/strict'
import { createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearRestoreMarker, consumeRestoreMarker, createPolicyReader, decideAutomaticApply, relayIdle, writeRestoreMarker } from '../auto-apply.mjs'
import { signedMessage } from '../update-manifest.mjs'

const key = createPrivateKey({ key: Buffer.from(`302e020100300506032b657004220420${'0b'.repeat(32)}`, 'hex'), format: 'der', type: 'pkcs8' })
const trusted = Buffer.from(createPublicKey(key).export({ format: 'jwk' }).x, 'base64url').toString('hex')
const day = 24 * 3600_000
const now = Date.UTC(2026, 11, 20, 12)
const policy = { version: '0.2.0', applyWhenIdle: true, publishedMs: now - day }
const facts = (change = {}) => ({
  platform: 'linux', staged: '0.2.0', policy, now, relay: { available: true, status: 'off', wanted: false }, callActive: false,
  suspended: false, quitting: false, window: { exists: true, visible: true, focused: true }, attempted: new Set(), ...change,
})

test('an idle, focused window with a signed manifest for the staged version may apply, whatever its age', () => {
  assert.deepEqual(decideAutomaticApply(facts()), { ok: true, restore: { visible: true, hosting: false } })
})

test('each refusal, by reason', () => {
  const cases = [
    ['nothing-staged', { staged: undefined }],
    ['already-attempted', { attempted: new Set(['0.2.0']) }],
    ['manifest-does-not-name-staged', { policy: undefined }],
    ['manifest-does-not-name-staged', { policy: { ...policy, version: '0.2.1' } }],
    ['manifest-does-not-allow', { policy: { ...policy, applyWhenIdle: false } }],
    ['manifest-does-not-allow', { policy: { ...policy, applyWhenIdle: 'true' } }],
    ['call', { callActive: true }],
    ['closing', { suspended: true }],
    ['closing', { quitting: true }],
    ['no-window', { window: { exists: false } }],
    ['visible-not-focused', { window: { exists: true, visible: true, focused: false } }],
    ['relay-busy', { relay: { available: true, status: 'running', counts: { allocations: 1 } } }],
    ['relay-busy', { relay: { available: true, status: 'running' } }],
    ['relay-busy', { relay: { available: true, status: 'starting' } }],
    ['relay-busy', { relay: { available: true, status: 'stopping' } }],
  ]
  for (const [reason, change] of cases) assert.deepEqual(decideAutomaticApply(facts(change)), { ok: false, reason }, JSON.stringify(change))
})

test('the release time plays no part: just published, in the future or absent still applies', () => {
  for (const publishedMs of [now, now + day, undefined, null]) {
    assert.deepEqual(decideAutomaticApply(facts({ policy: { ...policy, publishedMs } })), { ok: true, restore: { visible: true, hosting: false } })
  }
})

test('the Mac follows the same rules as everything else', () => {
  assert.deepEqual(decideAutomaticApply(facts({ platform: 'darwin' })), { ok: true, restore: { visible: true, hosting: false } })
  assert.deepEqual(decideAutomaticApply(facts({ platform: 'darwin', policy: { ...policy, applyWhenIdle: false } })), { ok: false, reason: 'manifest-does-not-allow' })
  assert.deepEqual(decideAutomaticApply(facts({ platform: 'darwin', callActive: true })), { ok: false, reason: 'call' })
})

test('hidden in the tray and idle applies, and says it was hidden', () => {
  assert.deepEqual(decideAutomaticApply(facts({ window: { exists: true, visible: false, focused: false } })), { ok: true, restore: { visible: false, hosting: false } })
})

test('a running relay holds the update even with nobody allocated; only a stopped relay lets it apply, and the marker keeps what was wanted', () => {
  const running = { available: true, status: 'running', wanted: true, counts: { allocations: 0 } }
  assert.equal(relayIdle(running), false)
  assert.deepEqual(decideAutomaticApply(facts({ relay: running })), { ok: false, reason: 'relay-busy' })
  for (const status of ['starting', 'stopping', 'running', 'paused', undefined, 'anything-new']) {
    assert.equal(relayIdle({ available: true, status, wanted: true, counts: { allocations: 0 } }), false, String(status))
  }
  for (const status of ['off', 'failed', 'cannot-host']) assert.equal(relayIdle({ available: true, status }), true, status)
  assert.equal(relayIdle({ available: false }), true)
  assert.equal(relayIdle(undefined), true)
  // Stopped but wanted (say, paused by a wake or a failure): applies, and hosting is put back as it was.
  assert.deepEqual(decideAutomaticApply(facts({ relay: { available: true, status: 'failed', wanted: true } })), { ok: true, restore: { visible: true, hosting: true } })
  // Never wanted: never turned on.
  assert.deepEqual(decideAutomaticApply(facts({ relay: { available: true, status: 'off', wanted: false } })), { ok: true, restore: { visible: true, hosting: false } })
})

test('the marker is read once, then gone, and only when fresh; a failed swap still gets its state back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kithmoot-restore-'))
  try {
    const file = join(dir, 'update-restore.json')
    writeRestoreMarker(file, { version: '0.2.0', visible: false, hosting: false }, 1000)
    assert.deepEqual(consumeRestoreMarker(file, { now: 2000 }), { visible: false, hosting: false })
    assert.equal(existsSync(file), false)
    assert.equal(consumeRestoreMarker(file, { now: 2000 }), undefined)
    writeRestoreMarker(file, { version: '0.2.0', visible: true, hosting: true }, 1000)
    assert.deepEqual(consumeRestoreMarker(file, { now: 2000 }), { visible: true, hosting: true }, 'the old copy came back: its relay and window are still restored')
    writeRestoreMarker(file, { version: '0.2.0', visible: true, hosting: true }, 1000)
    assert.equal(consumeRestoreMarker(file, { now: 1000 + 16 * 60_000 }), undefined, 'stale')
    writeFileSync(file, '{"v":1,"version":"0.2.0","visible":"yes","hosting":true,"at":1}')
    assert.equal(consumeRestoreMarker(file, { now: 2 }), undefined, 'malformed')
    writeRestoreMarker(file, { version: '0.2.0', visible: true, hosting: true })
    clearRestoreMarker(file)
    assert.equal(existsSync(file), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

const respond = (routes, seen = []) => async (url, options) => {
  seen.push({ url, options })
  const body = routes[url]
  return body === undefined ? new Response('missing', { status: 404 }) : new Response(body)
}

test('the policy reader insists on a signature and a refusing fetch', async () => {
  const origin = 'https://updates.test'
  const manifest = Buffer.from(JSON.stringify({ version: '0.2.0', published: '2026-12-19T12:00:00Z', applyWhenIdle: true, files: [] }))
  const sig = `${sign(null, signedMessage('downloads/release.json', manifest), key).toString('base64')}\n`
  const seen = []
  const read = createPolicyReader({ fetch: respond({ [`${origin}/downloads/release.json`]: manifest, [`${origin}/downloads/release.json.sig`]: sig }, seen), origin, keys: [trusted] })
  assert.deepEqual(await read(), { version: '0.2.0', applyWhenIdle: true, publishedMs: Date.UTC(2026, 11, 19, 12) })
  for (const { options } of seen) assert.deepEqual(options, { cache: 'no-store', redirect: 'error', credentials: 'omit' })
  // Changed after signing, a bad signature, no files and an unreadable body all give nothing.
  const tampered = Buffer.from(manifest.toString().replace('true', 'false'))
  assert.equal(await createPolicyReader({ fetch: respond({ [`${origin}/downloads/release.json`]: tampered, [`${origin}/downloads/release.json.sig`]: sig }), origin, keys: [trusted] })(), undefined)
  assert.equal(await createPolicyReader({ fetch: respond({}), origin, keys: [trusted] })(), undefined)
  assert.equal(await createPolicyReader({ fetch: respond({ [`${origin}/downloads/release.json`]: manifest, [`${origin}/downloads/release.json.sig`]: sig }), origin, keys: ['00'.repeat(32)] })(), undefined)
  const big = Buffer.alloc(70 * 1024, 32)
  assert.equal(await createPolicyReader({ fetch: respond({ [`${origin}/downloads/release.json`]: big, [`${origin}/downloads/release.json.sig`]: sig }), origin, keys: [trusted] })(), undefined)
})
