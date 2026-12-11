import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertNoBuilderPaths } from '../scripts/builder-paths.mjs'

const home = '/Users/example-builder'

/** A small packaged app: an executable, an ASAR and a resources folder. */
function packagedApp() {
  const dir = mkdtempSync(join(tmpdir(), 'builder-paths-'))
  mkdirSync(join(dir, 'resources', 'window-helper'), { recursive: true })
  writeFileSync(join(dir, 'kithmoot'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]))
  writeFileSync(join(dir, 'resources', 'app.asar'), 'bundled app')
  return dir
}

test('a packaged app without the builder home folder passes', async () => {
  await assertNoBuilderPaths(packagedApp(), home)
})

test('a packaged binary that embeds the builder home folder stops the release', async () => {
  const dir = packagedApp()
  writeFileSync(join(dir, 'resources', 'window-helper', 'share-window'), Buffer.concat([
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0]), Buffer.from(`${home}/WebstormProjects/kithmoot\0`), Buffer.alloc(16)]))
  await assert.rejects(assertNoBuilderPaths(dir, home), /resources\/window-helper\/share-window/)
})

test('an unusable home folder is refused instead of matching every file', async () => {
  for (const unusable of ['', '/']) await assert.rejects(assertNoBuilderPaths(packagedApp(), unusable), /home folder/)
})
