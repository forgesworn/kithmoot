import { describe, expect, it } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { gzipRelease, tarRelease, writeReleaseArchive } from './release-archive.mjs'

const MTIME = 1797335125

function tree(modes = { launcher: 0o755, notice: 0o644, directory: 0o755 }) {
  const root = mkdtempSync(join(tmpdir(), 'kithmoot-release-archive-'))
  mkdirSync(join(root, 'licenses'), { mode: modes.directory }); chmodSync(join(root, 'licenses'), modes.directory)
  mkdirSync(join(root, 'bin'))
  writeFileSync(join(root, 'kithmoot-node'), '#!/bin/sh\n'); chmodSync(join(root, 'kithmoot-node'), modes.launcher)
  writeFileSync(join(root, 'licenses', 'NOTICE.txt'), 'notice\n'); chmodSync(join(root, 'licenses', 'NOTICE.txt'), modes.notice)
  writeFileSync(join(root, 'licenses', 'Node-LICENSE.txt'), 'x'.repeat(1300)); chmodSync(join(root, 'licenses', 'Node-LICENSE.txt'), 0o644)
  writeFileSync(join(root, 'bin', 'wok-roomd'), 'relay'); chmodSync(join(root, 'bin', 'wok-roomd'), 0o755)
  return root
}

/** Reads ustar headers back, checking each checksum. */
function members(tar) {
  const found = []
  for (let offset = 0; offset + 512 <= tar.length;) {
    const block = tar.subarray(offset, offset + 512)
    if (block.every(byte => byte === 0)) break
    const text = (start, length) => block.subarray(start, start + length).toString('ascii').replace(/\0.*$/s, '')
    const size = parseInt(text(124, 12), 8)
    let sum = 0
    block.forEach((byte, index) => { sum += index >= 148 && index < 156 ? 32 : byte })
    found.push({ name: text(0, 100), mode: parseInt(text(100, 8), 8), uid: parseInt(text(108, 8), 8), gid: parseInt(text(116, 8), 8), size,
      mtime: parseInt(text(136, 12), 8), type: text(156, 1), magic: block.subarray(257, 265).toString('latin1'), uname: text(265, 32), gname: text(297, 32),
      checksumOk: parseInt(text(148, 8), 8) === sum, data: tar.subarray(offset + 512, offset + 512 + size).toString('latin1') })
    offset += 512 + Math.ceil(size / 512) * 512
  }
  return found
}

describe('release archives', () => {
  it('lists every entry in path order, owned by 0:0 with no names, one timestamp and normalised modes', () => {
    // A restrictive umask or a hand-set mode on the build machine must not reach the archive.
    const tar = tarRelease(tree({ launcher: 0o700, notice: 0o600, directory: 0o700 }), 'kithmoot-node-1.0.0-linux-arm64', MTIME)
    const listed = members(tar)
    expect(listed.map(entry => [entry.name, entry.type, entry.mode.toString(8)])).toEqual([
      ['kithmoot-node-1.0.0-linux-arm64/', '5', '700'],
      ['kithmoot-node-1.0.0-linux-arm64/bin/', '5', '755'],
      ['kithmoot-node-1.0.0-linux-arm64/bin/wok-roomd', '0', '755'],
      ['kithmoot-node-1.0.0-linux-arm64/kithmoot-node', '0', '755'],
      ['kithmoot-node-1.0.0-linux-arm64/licenses/', '5', '755'],
      // Code point order, as the published archives have it: 'O' sorts before 'o'.
      ['kithmoot-node-1.0.0-linux-arm64/licenses/NOTICE.txt', '0', '644'],
      ['kithmoot-node-1.0.0-linux-arm64/licenses/Node-LICENSE.txt', '0', '644'],
    ])
    for (const entry of listed) {
      expect(entry).toMatchObject({ uid: 0, gid: 0, uname: '', gname: '', mtime: MTIME, magic: 'ustar\u000000', checksumOk: true })
    }
    expect(listed.find(entry => entry.name.endsWith('/Node-LICENSE.txt')).data).toBe('x'.repeat(1300))
    expect(tar.length % 10240).toBe(0)
  })

  it('gives the same bytes for the same files wherever the tree is on disk', () => {
    const name = 'kithmoot-node-1.0.0-linux-x64'
    const first = gzipRelease(tarRelease(tree(), name, MTIME), MTIME), second = gzipRelease(tarRelease(tree(), name, MTIME), MTIME)
    expect(first.equals(second)).toBe(true)
    expect(gzipRelease(tarRelease(tree(), name, MTIME + 1), MTIME + 1).equals(first)).toBe(false)
  })

  it('writes a gzip header with no file name, the archive timestamp and no operating system', () => {
    const tar = tarRelease(tree(), 'kithmoot-node-1.0.0-linux-x64', MTIME), gzip = gzipRelease(tar, MTIME)
    expect([...gzip.subarray(0, 4)]).toEqual([0x1f, 0x8b, 8, 0])
    expect(gzip.readUInt32LE(4)).toBe(MTIME)
    expect([gzip[8], gzip[9]]).toEqual([2, 0xff])
    expect(gunzipSync(gzip).equals(tar)).toBe(true)
  })

  it('writes a new archive only and reports its hashes', () => {
    const root = tree(), archive = join(mkdtempSync(join(tmpdir(), 'kithmoot-release-out-')), 'release.tar.gz')
    const written = writeReleaseArchive(root, 'kithmoot-node-1.0.0-linux-x64', MTIME, archive)
    expect(written.bytes).toBe(readFileSync(archive).length)
    expect(written.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(() => writeReleaseArchive(root, 'kithmoot-node-1.0.0-linux-x64', MTIME, archive)).toThrow()
  })

  it('refuses links and paths a ustar header cannot hold', () => {
    const linked = tree(); symlinkSync('kithmoot-node', join(linked, 'bin', 'link'))
    expect(() => tarRelease(linked, 'kithmoot-node-1.0.0-linux-x64', MTIME)).toThrow(/unexpected link/)
    expect(() => tarRelease(tree(), 'k'.repeat(90), MTIME)).toThrow(/at most 100 bytes/)
    expect(() => tarRelease(tree(), 'kithmoot-node-1.0.0-linux-x64', -1)).toThrow(/timestamp/)
  })
})
