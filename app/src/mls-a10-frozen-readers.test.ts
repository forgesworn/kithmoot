import { expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
const digest = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
it('executes pinned old-reader fixtures from the exact a10 compatibility baseline', () => {
  const manifest = JSON.parse(readFileSync(new URL('./mls-a10-frozen-readers.fixture.json', import.meta.url), 'utf8'))
  expect(manifest.sourceCommit).toBe('a10ba7198974fc2a4c10d529425aef71e82fe012')
  for (const [name, entry] of Object.entries(manifest.files) as [string, { fixtureSha256: string; originalSha256?: string; exactFunctionSha256?: string }][]) {
    const bytes = readFileSync(new URL(name, import.meta.url))
    expect(digest(bytes)).toBe(entry.fixtureSha256)
    // Undo only the fixture import redirects and verify the original A10
    // hashes too. A changed current reader must never update this baseline.
    if (entry.originalSha256) {
      let original = bytes.toString('utf8')
        .replaceAll("-a10-frozen.fixture.js'", ".js'")
        .replaceAll("from './vmls-revocation-request.js'", "from '../../src/vmls-revocation-request.js'")
      if (name === 'vmls-revocation-request-a10-frozen.fixture.ts') {
        original = original.replaceAll("from '../../src/", "from './")
      }
      expect(digest(original), name).toBe(entry.originalSha256)
    }
    if (entry.exactFunctionSha256) {
      const source = bytes.toString('utf8'), start = source.indexOf('export function mlsGrantCustody(value: unknown)')
      expect(digest(source.slice(start))).toBe(entry.exactFunctionSha256)
    }
  }
  for (const [name, hash] of Object.entries(manifest.unchangedDataContractDependencies)) expect(digest(readFileSync(new URL(name, import.meta.url)))).toBe(hash)
  const custody = readFileSync(new URL('./mls-grant-custody.ts', import.meta.url), 'utf8'), start = custody.indexOf('export function mlsGrantCustodyRecords('), end = custody.indexOf('export function mlsGrantCustody(value:', start)
  expect(digest(custody.slice(start, end))).toBe(manifest.legacyRecordDecoderSha256)

})
