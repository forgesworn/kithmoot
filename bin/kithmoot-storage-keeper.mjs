#!/usr/bin/env node
/**
 * Optional standalone delegated storage grant keeper CLI.
 *
 * Self-hostable beside any Wildbloom storage node (outbound HTTPS only; no
 * inbound port required). Holds only its own dedicated keeper key and ledger
 * file — never the room authority key, personal signing key, room messages or
 * file decryption keys.
 */
import { readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { createServer } from 'node:http'
import { hexToBytes } from '@noble/hashes/utils'
import { DelegatedStorageKeeper } from '../dist/src/node/delegated-grant-keeper.js'

function arg(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log([
    'Usage: kithmoot-storage-keeper --state <file> --node <host=https://origin> [--listen 127.0.0.1:8788]',
    '',
    'Environment:',
    '  KITHMOOT_KEEPER_SECRET_HEX   64-char hex secret key dedicated to this keeper only',
    '',
    'This process never accepts or stores a room authority key, personal signing key,',
    'room message ciphertext or file decryption key.',
  ].join('\n'))
  process.exit(0)
}

const statePath = arg('--state')
const nodePair = arg('--node')
const listenAddr = arg('--listen') ?? '127.0.0.1:8788'
const secretHex = process.env.KITHMOOT_KEEPER_SECRET_HEX?.trim()

if (!statePath || !nodePair || !secretHex || !/^[0-9a-f]{64}$/i.test(secretHex)) {
  console.error('Provide --state <file>, --node <host=https://origin>, and 64-hex KITHMOOT_KEEPER_SECRET_HEX.')
  process.exit(2)
}

const [host, origin] = nodePair.split('=', 2)
if (!host || !origin) {
  console.error('--node must be formatted as <hostname>=<https://origin>')
  process.exit(2)
}

let tmpSeq = 0
const store = {
  async load() {
    try { return await readFile(statePath, 'utf8') } catch (e) {
      if (e && e.code === 'ENOENT') return undefined
      throw e
    }
  },
  async save(json) {
    await mkdir(dirname(statePath), { recursive: true })
    const tmp = `${statePath}.${process.pid}.${++tmpSeq}.tmp`
    try {
      await writeFile(tmp, json, { mode: 0o600 })
      await rename(tmp, statePath)
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {})
      throw err
    }
  },
}

const keeper = await DelegatedStorageKeeper.open({
  keeperSk: hexToBytes(secretHex),
  nodeOrigins: { [host]: origin },
  store,
  verifyKith: async () => 'wait',
})

const [bindHost, bindPortText] = listenAddr.split(':', 2)
const server = createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ ok: true, keeper: keeper.pubkey }))
    return
  }
  res.writeHead(404).end()
})
server.listen(Number(bindPortText), bindHost, () => {
  console.log(JSON.stringify({ event: 'ready', keeper: keeper.pubkey, listen: listenAddr }))
})
