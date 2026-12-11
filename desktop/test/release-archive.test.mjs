import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { createReleaseArchive, ownerFlags } from '../scripts/release-archive.mjs'

/** The owner fields of every tar header, and of every pax record that overrides them. */
function ownerRecords(gzipped) {
  const tar = gunzipSync(gzipped)
  const records = []
  for (let at = 0; at + 512 <= tar.length;) {
    const header = tar.subarray(at, at + 512)
    if (header.every(byte => byte === 0)) break
    const field = (offset, length) => header.subarray(offset, offset + length).toString('latin1').split('\0')[0]
    const octal = (offset, length) => parseInt(field(offset, length).trim() || '0', 8)
    const size = octal(124, 12)
    records.push({ name: field(0, 100), uid: octal(108, 8), gid: octal(116, 8), uname: field(265, 32), gname: field(297, 32) })
    if (['x', 'g'].includes(field(156, 1))) {
      const pax = Object.fromEntries(tar.subarray(at + 512, at + 512 + size).toString('utf8').split('\n')
        .map(line => /^\d+ ([^=]+)=(.*)$/.exec(line)).filter(Boolean).map(([, key, value]) => [key, value]))
      records.push({ name: `pax: ${field(0, 100)}`, uid: Number(pax.uid ?? 0), gid: Number(pax.gid ?? 0), uname: pax.uname ?? '', gname: pax.gname ?? '' })
    }
    at += 512 + Math.ceil(size / 512) * 512
  }
  return records
}

test('a release archive records no builder account', () => {
  const work = mkdtempSync(join(tmpdir(), 'release-archive-'))
  const app = join(work, 'src', 'KithMoot-linux-x64')
  mkdirSync(join(app, 'resources'), { recursive: true })
  writeFileSync(join(app, 'kithmoot'), '#!/bin/sh\n', { mode: 0o755 })
  writeFileSync(join(app, 'resources', 'app.asar'), 'app')
  const archive = join(work, 'KithMoot-0.0.0-linux-x64.tar.gz')
  createReleaseArchive(archive, join(work, 'src'), 'KithMoot-linux-x64')
  const records = ownerRecords(readFileSync(archive))
  assert.ok(records.some(record => record.name.endsWith('resources/app.asar')))
  for (const { name, uid, gid, uname, gname } of records) {
    assert.deepEqual({ uid, gid }, { uid: 0, gid: 0 }, name)
    assert.ok(['', 'root'].includes(uname) && ['', 'root'].includes(gname), `${name} records the owner ${uname}:${gname}`)
  }
})

test('owner flags suit both tar implementations and refuse an unknown one', () => {
  assert.deepEqual(ownerFlags('bsdtar 3.5.3 - libarchive 3.5.3 zlib/1.2.12'), ['--numeric-owner', '--uid', '0', '--gid', '0'])
  assert.deepEqual(ownerFlags('tar (GNU tar) 1.35\nCopyright (C) 2023'), ['--numeric-owner', '--owner=0', '--group=0'])
  assert.throws(() => ownerFlags('busybox tar'), /cannot record archives/)
})
