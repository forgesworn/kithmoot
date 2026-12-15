import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { constants, crc32, deflateRawSync } from 'node:zlib'

// Packs a built release directory as a .tar.gz. The tar inside depends only
// on the files, so the same inputs give the same tar on any machine. Every
// entry is owned by 0:0 with no user or group name, carries one timestamp, and
// has a normalised mode: the top directory 0700, other directories 0755, files
// 0755 or 0644 by their executable bit. Headers are POSIX ustar, entries in
// path order, the layout Python's tarfile writes in PAX format. The compressed
// bytes also depend on the zlib build doing the compressing, so compare a
// rebuild with a published archive by its decompressed tar or its release.json.
const BLOCK = 512, RECORD = BLOCK * 20

function header(name, mode, size, type, mtime) {
  if (!/^[\x21-\x7e]+$/.test(name) || name.length > 100) throw Error(`Archive path must be printable ASCII of at most 100 bytes: ${name}`)
  const block = Buffer.alloc(BLOCK)
  const octal = (value, width, offset) => block.write(value.toString(8).padStart(width - 1, '0') + '\0', offset, 'ascii')
  block.write(name, 0, 'ascii')
  octal(mode, 8, 100); octal(0, 8, 108); octal(0, 8, 116); octal(size, 12, 124); octal(mtime, 12, 136)
  block.write('        ', 148, 'ascii'); block.write(type, 156, 'ascii'); block.write('ustar\0' + '00', 257, 'ascii')
  let sum = 0
  for (const byte of block) sum += byte
  block.write(sum.toString(8).padStart(6, '0') + '\0', 148, 'ascii')
  return block
}

/** Paths below `directory`, depth first, each directory before its contents,
 * siblings in code point order. */
function entries(directory, prefix = '') {
  const found = []
  const items = readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  for (const item of items) {
    const path = prefix ? `${prefix}/${item.name}` : item.name
    if (item.isDirectory()) found.push({ path, directory: true }, ...entries(join(directory, item.name), path))
    else if (item.isFile()) found.push({ path, directory: false })
    else throw Error(`Release output contains an unexpected link or special file: ${path}`)
  }
  return found
}

export function tarRelease(directory, name, mtime) {
  if (!Number.isSafeInteger(mtime) || mtime < 0 || mtime > 0o77777777777) throw Error('Archive timestamp must be whole seconds since 1970')
  const chunks = [header(`${name}/`, 0o700, 0, '5', mtime)]
  for (const entry of entries(directory)) {
    const path = `${name}/${entry.path}`
    if (entry.directory) { chunks.push(header(`${path}/`, 0o755, 0, '5', mtime)); continue }
    const absolute = join(directory, entry.path), data = readFileSync(absolute)
    chunks.push(header(path, statSync(absolute).mode & 0o111 ? 0o755 : 0o644, data.length, '0', mtime), data)
    if (data.length % BLOCK) chunks.push(Buffer.alloc(BLOCK - data.length % BLOCK))
  }
  chunks.push(Buffer.alloc(BLOCK * 2))
  const length = chunks.reduce((total, chunk) => total + chunk.length, 0)
  if (length % RECORD) chunks.push(Buffer.alloc(RECORD - length % RECORD))
  return Buffer.concat(chunks)
}

/** gzip with no file name, the archive's timestamp, best compression and an
 * unknown operating system, so the header carries no build machine detail. */
export function gzipRelease(tar, mtime) {
  const head = Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 2, 0xff]); head.writeUInt32LE(mtime, 4)
  const tail = Buffer.alloc(8); tail.writeUInt32LE(crc32(tar), 0); tail.writeUInt32LE(tar.length % 2 ** 32, 4)
  return Buffer.concat([head, deflateRawSync(tar, { level: constants.Z_BEST_COMPRESSION, memLevel: 8, windowBits: 15 }), tail])
}

export function writeReleaseArchive(directory, name, mtime, archive) {
  const tar = tarRelease(directory, name, mtime), bytes = gzipRelease(tar, mtime)
  writeFileSync(archive, bytes, { flag: 'wx', mode: 0o644 })
  return { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), tarSha256: createHash('sha256').update(tar).digest('hex'), mtime }
}
