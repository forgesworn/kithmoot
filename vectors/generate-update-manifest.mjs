// Regenerate vectors/update-manifest.json: node vectors/generate-update-manifest.mjs
// Test keys from fixed seeds (never a real key); Ed25519 is deterministic, so the output is stable.
import { createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { signedMessage } from '../desktop/update-manifest.mjs'
const key = seedHex => createPrivateKey({ key: Buffer.from('302e020100300506032b657004220420' + seedHex, 'hex'), format: 'der', type: 'pkcs8' })
const pub = k => Buffer.from(createPublicKey(k).export({ format: 'jwk' }).x, 'base64url').toString('hex')
const signer = key('01'.repeat(32)), other = key('02'.repeat(32))
const sig = (k, label, text) => sign(null, signedMessage(label, Buffer.from(text, 'utf8')), k).toString('base64')
const desktop = '{\n  "version": "0.2.0",\n  "files": [\n    {"filename": "KithMoot-0.2.0-windows-x64.zip", "version": "0.2.0", "sha256": "' + 'ab'.repeat(32) + '", "bytes": 1000}\n  ]\n}\n'
const android = '{\n  "schemaVersion": 1,\n  "applicationId": "dev.forgesworn.kithmoot",\n  "versionName": "0.7.0",\n  "versionCode": 80,\n  "apkSha256": "' + 'cd'.repeat(32) + '",\n  "apkBytes": 2000,\n  "downloadFilename": "kithmoot-0.7.0-production.apk"\n}\n'
// The same two manifests once release tooling adds the policy fields. The
// message construction is unchanged, so a verifier built before the fields
// existed accepts these as they are.
const desktopPolicy = desktop.replace('"version": "0.2.0",', '"version": "0.2.0",\n  "published": "2026-12-18T09:30:00Z",\n  "applyWhenIdle": true,')
const androidPolicy = android.replace('"versionCode": 80,', '"versionCode": 80,\n  "published": "2026-12-18T09:30:00.250Z",\n  "applyWhenIdle": true,')
const flip = (b64, i) => { const b = Buffer.from(b64, 'base64'); b[i] ^= 1; return b.toString('base64') }
const cases = []
for (const [label, text] of [['downloads/release.json', desktop], ['android-release.json', android]]) {
  const good = sig(signer, label, text)
  const other_label = label === 'android-release.json' ? 'downloads/release.json' : 'android-release.json'
  cases.push(
    { description: `${label}: signed by the trusted key`, label, manifest: text, signature: good, valid: true },
    { description: `${label}: one byte of the manifest changed`, label, manifest: text.replace('"version', '"versioN'), signature: good, valid: false },
    { description: `${label}: trailing newline removed`, label, manifest: text.slice(0, -1), signature: good, valid: false },
    { description: `${label}: one bit of the signature flipped`, label, manifest: text, signature: flip(good, 10), valid: false },
    { description: `${label}: signed by a key the app does not trust`, label, manifest: text, signature: sig(other, label, text), valid: false },
    { description: `${label}: signature made for the other manifest`, label, manifest: text, signature: sig(signer, other_label, text), valid: false },
    { description: `${label}: signature truncated`, label, manifest: text, signature: good.slice(0, 80), valid: false },
    { description: `${label}: signature not base64`, label, manifest: text, signature: '!'.repeat(86) + '==', valid: false },
  )
}
const tampered = (text, from, to) => { if (!text.includes(from)) throw new Error(from); return text.replace(from, to) }
for (const [label, text] of [['downloads/release.json', desktopPolicy], ['android-release.json', androidPolicy]]) {
  const good = sig(signer, label, text)
  const publishedNow = /"published": "([^"]+)"/.exec(text)[1]
  cases.push(
    { description: `${label}: published and applyWhenIdle present, signed by the trusted key`, label, manifest: text, signature: good, valid: true },
    { description: `${label}: published moved a day earlier after signing`, label, manifest: tampered(text, publishedNow, '2026-12-17T09:30:00Z'), signature: good, valid: false },
    { description: `${label}: applyWhenIdle switched off after signing`, label, manifest: tampered(text, '"applyWhenIdle": true', '"applyWhenIdle": false'), signature: good, valid: false },
    { description: `${label}: applyWhenIdle added after signing`, label, manifest: tampered(text, '"applyWhenIdle": true,', '"applyWhenIdle": true, "applyWhenIdle": true,'), signature: good, valid: false },
    { description: `${label}: applyWhenIdle removed after signing (the server cannot switch it off either)`, label, manifest: tampered(text, '  "applyWhenIdle": true,\n', ''), signature: good, valid: false },
  )
}
// What a client reads from a verified manifest. The one rule: automatic apply
// is allowed when `applyWhenIdle` is exactly the boolean true, and for no other
// reason. `published` is signed and informative; its age, absence or form never
// changes the answer. `now` (the client clock) is recorded to show that.
const policy = (description, manifest, now, expected) => ({ description, manifest: JSON.stringify(manifest), now, ...expected })
const day = 24 * 3600 * 1000
const t0 = Date.parse('2026-12-18T09:30:00Z')
const policyCases = [
  policy('flag on, published a second ago', { version: '0.2.0', published: '2026-12-18T09:30:00Z', applyWhenIdle: true }, t0 + 1000, { applyWhenIdle: true, publishedMs: t0, mayApply: true }),
  policy('flag on, published a day ago', { version: '0.2.0', published: '2026-12-18T09:30:00Z', applyWhenIdle: true }, t0 + day, { applyWhenIdle: true, publishedMs: t0, mayApply: true }),
  policy('flag on, published in the future by the client clock', { version: '0.2.0', published: '2026-12-18T09:30:00Z', applyWhenIdle: true }, t0 - day, { applyWhenIdle: true, publishedMs: t0, mayApply: true }),
  policy('fractional seconds are read', { version: '0.2.0', published: '2026-12-18T09:30:00.250Z', applyWhenIdle: true }, t0 + 250, { applyWhenIdle: true, publishedMs: t0 + 250, mayApply: true }),
  policy('flag on, published absent', { version: '0.2.0', applyWhenIdle: true }, t0, { applyWhenIdle: true, publishedMs: null, mayApply: true }),
  policy('flag on, published is a bare date', { version: '0.2.0', published: '2026-12-18', applyWhenIdle: true }, t0, { applyWhenIdle: true, publishedMs: null, mayApply: true }),
  policy('flag on, published has a zone offset', { version: '0.2.0', published: '2026-12-18T09:30:00+00:00', applyWhenIdle: true }, t0, { applyWhenIdle: true, publishedMs: null, mayApply: true }),
  policy('flag on, published is not a real day', { version: '0.2.0', published: '2026-02-31T09:30:00Z', applyWhenIdle: true }, t0, { applyWhenIdle: true, publishedMs: null, mayApply: true }),
  policy('flag on, published is a number', { version: '0.2.0', published: t0, applyWhenIdle: true }, t0, { applyWhenIdle: true, publishedMs: null, mayApply: true }),
  policy('flag false', { version: '0.2.0', published: '2026-12-18T09:30:00Z', applyWhenIdle: false }, t0 + 9 * day, { applyWhenIdle: false, publishedMs: t0, mayApply: false }),
  policy('flag absent (a manifest from before the fields)', { version: '0.2.0' }, t0 + 9 * day, { applyWhenIdle: false, publishedMs: null, mayApply: false }),
  policy('flag is the string "true", not the boolean', { version: '0.2.0', published: '2026-12-18T09:30:00Z', applyWhenIdle: 'true' }, t0 + 9 * day, { applyWhenIdle: false, publishedMs: t0, mayApply: false }),
  policy('flag is 1, not the boolean', { version: '0.2.0', published: '2026-12-18T09:30:00Z', applyWhenIdle: 1 }, t0 + 9 * day, { applyWhenIdle: false, publishedMs: t0, mayApply: false }),
  policy('flag is null', { version: '0.2.0', published: '2026-12-18T09:30:00Z', applyWhenIdle: null }, t0 + 9 * day, { applyWhenIdle: false, publishedMs: t0, mayApply: false }),
]
writeFileSync(new URL('./update-manifest.json', import.meta.url), JSON.stringify({
  description: 'Signed update manifests: Ed25519 over "kithmoot/v1/update-manifest\\n" + label + "\\n" + the manifest bytes, signature base64 in the .sig file. See docs/updates.md.',
  trustedKeys: [pub(signer)],
  untrustedKeyForReference: pub(other),
  cases,
  policyCases,
}, null, 2) + '\n')
console.log(cases.length, pub(signer))
