import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createPublicKey, verify } from 'node:crypto'
import { MANIFESTS, SOAK_MS, UPDATE_KEYS, boundedDigest, compareVersions, desktopUpdate, manifestPolicy, mayApplyAutomatically, parsePublished, stampPublished, verifyManifest } from '../update-manifest.mjs'

const site = relative => readFile(new URL(`../../site/${relative}`, import.meta.url))
const vectors = JSON.parse(await readFile(new URL('../../vectors/update-manifest.json', import.meta.url), 'utf8'))

test('every update-manifest vector verifies, or fails, as recorded', () => {
  assert.ok(vectors.cases.length >= 16)
  for (const v of vectors.cases) {
    assert.equal(verifyManifest(v.label, Buffer.from(v.manifest, 'utf8'), v.signature, vectors.trustedKeys), v.valid, v.description)
  }
})

test('the test key is not one the apps trust', () => {
  const good = vectors.cases.find(v => v.valid)
  assert.equal(verifyManifest(good.label, Buffer.from(good.manifest), good.signature), false)
})

test('the published manifests carry a signature by a key the apps trust', async () => {
  assert.equal(UPDATE_KEYS.length, 2)
  for (const key of UPDATE_KEYS) assert.match(key, /^[0-9a-f]{64}$/)
  for (const label of Object.values(MANIFESTS)) {
    const [bytes, sig] = await Promise.all([site(label), site(`${label}.sig`)])
    assert.equal(verifyManifest(label, bytes, sig), true, `${label}.sig: run node scripts/update-signing.mjs sign`)
  }
})

test('versions compare numerically and refuse anything else', () => {
  assert.equal(compareVersions('0.1.10', '0.1.9'), 1)
  assert.equal(compareVersions('0.1.47', '0.1.47'), 0)
  assert.equal(compareVersions('0.1.47', '1.0.0'), -1)
  for (const bad of ['0.1', '0.1.47-beta', 'v0.1.47', '01.1.1', '']) assert.throws(() => compareVersions(bad, '0.1.0'))
})

const manifest = (version, files) => Buffer.from(JSON.stringify({ version, files }))
const windows = version => ({ filename: `KithMoot-${version}-windows-x64.zip`, version, sha256: 'a'.repeat(64), bytes: 100 })

test('a newer release offers this platform\'s archive', () => {
  assert.deepEqual(desktopUpdate(manifest('0.2.0', [windows('0.2.0')]), { currentVersion: '0.1.47', platform: 'win32', arch: 'x64' }),
    { version: '0.2.0', filename: 'KithMoot-0.2.0-windows-x64.zip', sha256: 'a'.repeat(64), bytes: 100 })
})

test('the same or an older release offers nothing, so a replayed manifest cannot downgrade', () => {
  for (const version of ['0.1.47', '0.1.46', '0.0.1']) {
    assert.equal(desktopUpdate(manifest(version, [windows(version)]), { currentVersion: '0.1.47', platform: 'win32', arch: 'x64' }), undefined)
  }
})

test('platforms with their own updater, or no archive in the release, are offered nothing', () => {
  const m = manifest('0.2.0', [windows('0.2.0')])
  assert.equal(desktopUpdate(m, { currentVersion: '0.1.0', platform: 'darwin', arch: 'arm64' }), undefined)
  assert.equal(desktopUpdate(m, { currentVersion: '0.1.0', platform: 'linux', arch: 'x64' }), undefined)
})

test('a malformed entry is refused, not half-trusted', () => {
  const opts = { currentVersion: '0.1.0', platform: 'win32', arch: 'x64' }
  for (const change of [{ sha256: 'A'.repeat(64) }, { sha256: 'a'.repeat(63) }, { bytes: 0 }, { bytes: 1.5 }, { bytes: 2 ** 40 }, { version: '0.1.9' }]) {
    assert.throws(() => desktopUpdate(manifest('0.2.0', [{ ...windows('0.2.0'), ...change }]), opts), JSON.stringify(change))
  }
  assert.throws(() => desktopUpdate(Buffer.from('not json'), opts))
  assert.throws(() => desktopUpdate(manifest('latest', []), opts))
})

test('a bounded digest stops at the declared size', () => {
  const digest = boundedDigest(4)
  digest.update(Buffer.from('abcd'))
  assert.throws(() => digest.update(Buffer.from('e')), /larger/)
  const ok = boundedDigest(3)
  ok.update(Buffer.from('abc'))
  assert.deepEqual(ok.finish(), { bytes: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' })
})

test('the policy vectors read as recorded', () => {
  assert.ok(vectors.policyCases.length >= 14)
  for (const v of vectors.policyCases) {
    const policy = manifestPolicy(Buffer.from(v.manifest, 'utf8'))
    assert.equal(policy.applyWhenIdle, v.applyWhenIdle, v.description)
    assert.equal(policy.publishedMs ?? null, v.publishedMs, v.description)
    assert.equal(mayApplyAutomatically(policy, v.now), v.mayApply, v.description)
  }
})

test('a verifier written before the new fields existed accepts a manifest that carries them', () => {
  // The signed message is a domain tag, the label and the served bytes. It
  // names no field, so adding fields cannot change what an old client checks.
  // This verifier is deliberately independent of update-manifest.mjs.
  const oldVerify = (label, bytes, signature, keys) => {
    const message = Buffer.concat([Buffer.from(`kithmoot/v1/update-manifest\n${label}\n`, 'utf8'), Buffer.from(bytes)])
    const sig = Buffer.from(signature.trim(), 'base64')
    return keys.some(hex => verify(null, message, createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(hex, 'hex').toString('base64url') }, format: 'jwk' }), sig))
  }
  const withFields = vectors.cases.filter(v => /published and applyWhenIdle present/.test(v.description))
  assert.equal(withFields.length, 2)
  for (const v of withFields) {
    assert.match(v.manifest, /"applyWhenIdle": true/)
    assert.equal(oldVerify(v.label, Buffer.from(v.manifest), v.signature, vectors.trustedKeys), true, v.description)
    assert.equal(verifyManifest(v.label, Buffer.from(v.manifest), v.signature, vectors.trustedKeys), true, v.description)
  }
  // An old client's parser reads only the fields it knows.
  const desktop = withFields.find(v => v.label === MANIFESTS.desktop)
  assert.deepEqual(desktopUpdate(Buffer.from(desktop.manifest), { currentVersion: '0.1.0', platform: 'win32', arch: 'x64' }),
    { version: '0.2.0', filename: 'KithMoot-0.2.0-windows-x64.zip', sha256: 'ab'.repeat(32), bytes: 1000 })
})

test('published and applyWhenIdle are covered by the signature: each change after signing fails', () => {
  const tampered = vectors.cases.filter(v => /after signing/.test(v.description))
  assert.equal(tampered.length, 8)
  for (const v of tampered) assert.equal(verifyManifest(v.label, Buffer.from(v.manifest), v.signature, vectors.trustedKeys), false, v.description)
})

test('only a full UTC timestamp is a release time', () => {
  assert.equal(parsePublished('2026-12-18T09:30:00Z'), Date.UTC(2026, 11, 18, 9, 30))
  assert.equal(parsePublished('2026-12-18T09:30:00.5Z'), Date.UTC(2026, 11, 18, 9, 30, 0, 500))
  for (const bad of ['2026-12-18', '2026-12-18T09:30Z', '2026-12-18T09:30:00', '2026-12-18T09:30:00+00:00', '2026-12-18 09:30:00Z', '2026-13-18T09:30:00Z', '2026-02-30T09:30:00Z', '2026-12-18T24:00:00Z', '2026-12-18T09:30:00.1234Z', 20261218, null, undefined, {}]) {
    assert.equal(parsePublished(bad), undefined, String(bad))
  }
})

test('the soak is 24 hours and the flag must be exactly true', () => {
  assert.equal(SOAK_MS, 24 * 3600_000)
  const published = Date.UTC(2026, 11, 18, 9, 30)
  assert.equal(mayApplyAutomatically({ applyWhenIdle: true, publishedMs: published }, published + SOAK_MS), true)
  assert.equal(mayApplyAutomatically({ applyWhenIdle: true, publishedMs: published }, published + SOAK_MS - 1), false)
  assert.equal(mayApplyAutomatically({ applyWhenIdle: true, publishedMs: published }, published - 1), false)
  assert.equal(mayApplyAutomatically({ applyWhenIdle: false, publishedMs: published }, published + 9 * SOAK_MS), false)
  assert.equal(mayApplyAutomatically({ applyWhenIdle: true, publishedMs: undefined }, published + 9 * SOAK_MS), false)
  assert.equal(mayApplyAutomatically({ applyWhenIdle: 'true', publishedMs: published }, published + 9 * SOAK_MS), false)
})

test('signing stamps the release time, never carries it from the previous release, and never moves it for the same one', () => {
  const now = new Date('2026-12-19T10:00:00.789Z')
  const bare = '{\n  "version": "0.2.0",\n  "published": "2026-12-18",\n  "files": []\n}\n'
  const stamped = stampPublished(bare, now)
  assert.equal(stamped, '{\n  "version": "0.2.0",\n  "published": "2026-12-19T10:00:00Z",\n  "files": []\n}\n')
  assert.equal(stampPublished('{\n  "version": "0.2.0"\n}\n', now), '{\n  "version": "0.2.0",\n  "published": "2026-12-19T10:00:00Z"\n}\n')
  // The same release, signed again: the text is returned as it was.
  assert.equal(stampPublished(stamped, new Date('2027-01-01T00:00:00Z'), stamped), stamped)
  assert.equal(stampPublished(stamped, new Date('2027-01-01T00:00:00Z')), stamped, 'with no committed copy to compare, a full time stands')
  // A new release that still carries the last release's full timestamp is reset.
  const carried = '{\n  "version": "0.2.1",\n  "published": "2026-12-19T10:00:00Z",\n  "files": []\n}\n'
  assert.equal(JSON.parse(stampPublished(carried, new Date('2026-12-30T08:00:00Z'), stamped)).published, '2026-12-30T08:00:00Z')
  // Android names its release differently.
  const android = v => `{\n  "schemaVersion": 1,\n  "versionName": "${v}",\n  "published": "2026-12-19T10:00:00Z"\n}\n`
  assert.equal(stampPublished(android('0.7.1'), new Date('2026-12-30T08:00:00Z'), android('0.7.0')).includes('2026-12-30T08:00:00Z'), true)
  assert.equal(stampPublished(android('0.7.0'), new Date('2026-12-30T08:00:00Z'), android('0.7.0')), android('0.7.0'))
  // A committed copy that cannot be read counts as a different release.
  assert.equal(JSON.parse(stampPublished(stamped, new Date('2026-12-30T08:00:00Z'), 'not json')).published, '2026-12-30T08:00:00Z')
  assert.throws(() => stampPublished('[]', now))
  assert.throws(() => stampPublished('not json', now))
})
