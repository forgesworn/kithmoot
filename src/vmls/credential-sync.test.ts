import { join } from 'node:path'
import { readFileSync, writeFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { hexToBytes } from '@noble/hashes/utils.js'
import { nip44 } from 'nostr-tools'
import { finalizeEvent, getPublicKey, type Event } from 'nostr-tools/pure'
import { verifyPersonCredential } from './binding.js'
import { openCredentialTombstone, sealCredentialTombstone, unwrapVmlsRevocationRequest, type VmlsRevocationIdentity } from '../vmls-revocation-request.js'

const suite = JSON.parse(readFileSync(new URL('../../vectors/vmls/credential-sync.json', import.meta.url), 'utf8')) as {
  now: number; credential: Event; keeper: string; testKeeperSecret: string
  cases: { name: string; event: Event; ok: boolean }[]
}
function identity(key: Uint8Array): VmlsRevocationIdentity {
  const shared = (peer: string) => nip44.v2.utils.getConversationKey(key, peer)
  return { pubkey: getPublicKey(key), signEvent: async template => finalizeEvent(template, key),
    encrypt: async (peer, plain) => nip44.v2.encrypt(plain, shared(peer)),
    decrypt: async (peer, cipher) => nip44.v2.decrypt(cipher, shared(peer)) }
}
const root = identity(new Uint8Array(32).fill(1)), keeper = identity(hexToBytes(suite.testKeeperSecret))
const expected = verifyPersonCredential(suite.credential, suite.now, root.pubkey)
const live = () => true
it.each(suite.cases)('private transfer $name', async ({ event, ok }) => {
  expect(keeper.pubkey).toBe(suite.keeper)
  const result = await openCredentialTombstone(event, keeper, expected, suite.now, live)
  expect(!!result).toBe(ok)
  expect(await unwrapVmlsRevocationRequest(event, keeper, suite.now)).toBeUndefined()
})
it('rechecks permission between decryptions and never reveals the target in the wrap', async () => {
  const signed = await root.signEvent({ kind: 5, tags: [['e', expected.id]], created_at: suite.now, content: '' })
  const wrap = await sealCredentialTombstone(root, keeper.pubkey, expected, signed, suite.now, live)
  expect(JSON.stringify(wrap)).not.toContain(expected.id)
  expect(JSON.stringify(wrap)).not.toContain(expected.identity)
  expect((await openCredentialTombstone(wrap, keeper, expected, suite.now, live))?.id).toBe(signed.id)
  let calls = 0
  const interrupted = { ...keeper, decrypt: async (peer: string, body: string) => { calls++; return keeper.decrypt(peer, body) } }
  expect(await openCredentialTombstone(wrap, interrupted, expected, suite.now, () => calls === 0)).toBeUndefined()
  expect(calls).toBe(1)
})

const exchange = process.env.VMLS_TEST_WRAP_EXCHANGE
if (exchange) it('exchanges fresh client wraps with the Kotlin test runner', async () => {
  if (process.env.VMLS_TEST_WRAP_STEP === 'write') {
    const deletion = await root.signEvent({ kind: 5, tags: [['e', expected.id]], created_at: suite.now, content: 'device revoked' })
    const event = await sealCredentialTombstone(root, keeper.pubkey, expected, deletion, suite.now, live)
    writeFileSync(join(exchange, 'web.json'), JSON.stringify(event), { flag: 'wx', mode: 0o600 })
    return
  }
  expect(process.env.VMLS_TEST_WRAP_STEP).toBe('read')
  const input: Event = JSON.parse(readFileSync(join(exchange, 'android.json'), 'utf8'))
  const signed = await openCredentialTombstone(input, keeper, expected, suite.now, live)
  expect(signed).toMatchObject({ kind: 5, tags: [['e', expected.id]], pubkey: expected.identity,
    created_at: suite.now - 1, content: '' })
  expect(await unwrapVmlsRevocationRequest(input, keeper, suite.now)).toBeUndefined()
})
