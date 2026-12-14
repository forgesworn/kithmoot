// Disposable Chromium lab only. The synthetic root, keeper and authorised
// depositor are distinct. Only the encrypted wrap may reach the event store.
import { nip44 } from 'nostr-tools'
import type { Event } from 'nostr-tools/pure'
import { bytesToHex } from '@noble/hashes/utils.js'
import { localIdentity } from '../src/identity.js'
import type { PersonCredential } from '../src/vmls/binding.js'
import { openCredentialTombstone, sealCredentialTombstone, type VmlsRevocationIdentity } from '../src/vmls-revocation-request.js'
import { keeperInboxDestination } from '../app/src/mls-keeper-inbox-auth.js'
import { publishMlsKeeperInboxDeposit } from '../app/src/mls-keeper-inbox-deposit-relay.js'
import { readMlsKeeperInboxPage } from '../app/src/mls-keeper-inbox-relay.js'
import { publishKeeperInboxPermission } from '../app/src/mls-keeper-permission-relay.js'

function signer(seed: Uint8Array): VmlsRevocationIdentity {
  const shared = (peer: string) => nip44.v2.utils.getConversationKey(seed, peer)
  return { ...localIdentity(seed), encrypt: async (peer, text) => nip44.v2.encrypt(text, shared(peer)),
    decrypt: async (peer, cipher) => nip44.v2.decrypt(cipher, shared(peer)) }
}

export async function deliverTombstone(box: string, issuerSeed: Uint8Array, keeperSeed: Uint8Array,
  known: PersonCredential, signed: Event, current: () => boolean): Promise<Event> {
  if (!/^[0-9a-f]{64}$/.test(box) || location.protocol !== 'http:' || location.hostname !== '127.0.0.1' ||
      Number(location.port) < 1024) throw Error('Expected the private loopback lab')
  const url = keeperInboxDestination(box)
  const socket = (destination: string) => {
    if (destination !== url || !current()) throw Error('Private route changed')
    return new WebSocket('ws://' + location.host + '/events')
  }
  const now = () => Math.floor(Date.now() / 1000)
  const issuer = signer(issuerSeed), keeper = signer(keeperSeed)
  const device = localIdentity(crypto.getRandomValues(new Uint8Array(32)))
  const grant = bytesToHex(crypto.getRandomValues(new Uint8Array(16)))
  const start = now()
  const permission = (status: string, created_at: number) => keeper.signEvent({ kind: 24242, created_at, content: '',
    tags: [['t', 'keeper-inbox-deposit'], ['server', url], ['device', device.pubkey], ['grant', grant],
      ['expiration', String(start + 3600)], ['status', status]] })
  const active = await permission('active', start)
  const wrap = await sealCredentialTombstone(issuer, keeper.pubkey, known, signed, now(), current)
  await publishKeeperInboxPermission(active, keeper, current, socket)
  try {
    await publishMlsKeeperInboxDeposit({ box, keeper: keeper.pubkey, permission: active, event: wrap, current,
      authenticate: request => device.signEvent({ kind: 22242, created_at: now(), content: '',
        tags: [['relay', url], ['challenge', request.challenge]] }), beforePublish: async () => {} }, socket)
    const page = await readMlsKeeperInboxPage({ relay: { url, read: true, write: false, circle: true },
      keeper: keeper.pubkey, since: now() - 9 * 86400, until: now(), current, authentication: keeper },
    socket, 5000, now, () => 'admin-journey')
    const matches = page.events.filter(event => event.id === wrap.id)
    if (!page.complete || matches.length !== 1) throw Error('Missing exact private receipt')
    const observed = await openCredentialTombstone(matches[0]!, keeper, known, now(), current)
    if (!observed || observed.id !== signed.id) throw Error('Missing the original signed deletion')
    return observed
  } finally {
    await publishKeeperInboxPermission(await permission('revoked', Math.max(now(), start + 1)), keeper, current, socket)
  }
}
