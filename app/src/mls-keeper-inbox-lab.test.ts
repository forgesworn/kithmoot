// WebSockets enter the selected Bothy lab through a loopback port.
// The signed URL always uses the paired node, never the forwarding port.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { nip44 } from 'nostr-tools'
import type { Event } from 'nostr-tools/pure'
import { localIdentity } from '../../src/identity.js'
import { verifyPersonCredential } from '../../src/vmls/binding.js'
import { openCredentialTombstone, sealCredentialTombstone, wrapVmlsRevocationRequest, unwrapVmlsRevocationRequest, type VmlsRevocationIdentity } from '../../src/vmls-revocation-request.js'
import { keeperInboxDestination } from './mls-keeper-inbox-auth.js'
import { publishMlsKeeperInboxDeposit } from './mls-keeper-inbox-deposit-relay.js'
import { readMlsKeeperInboxPage } from './mls-keeper-inbox-relay.js'
import { publishKeeperInboxPermission } from './mls-keeper-permission-relay.js'

const box = process.env.VMLS_INBOX_NODE ?? '11'.repeat(32)
if (!/^[0-9a-f]{64}$/.test(box)) throw Error('Expected a private lab node')
const url = keeperInboxDestination(box)
const live = () => true, now = () => Math.floor(Date.now() / 1000)
function identity(byte: number): VmlsRevocationIdentity {
  const key = new Uint8Array(32).fill(byte)
  const shared = (peer: string) => nip44.v2.utils.getConversationKey(key, peer)
  return { ...localIdentity(key), encrypt: async (peer, text) => nip44.v2.encrypt(text, shared(peer)),
    decrypt: async (peer, cipher) => nip44.v2.decrypt(cipher, shared(peer)) }
}
const root = identity(1), keeper = identity(4), device = identity(7)

it('pins the private lab destination to the synthetic node', () => {
  expect(keeperInboxDestination('11'.repeat(32))).toBe('ws://ceirceirceirceirceirceirceirceirceirceirceirceirceiq/events')
})

const dir = process.env.VMLS_INBOX_LAB
if (dir) it('delivers and checks fresh private revocations through the selected Bothy door', async () => {
  const port = Number(process.env.VMLS_INBOX_PORT), step = process.env.VMLS_INBOX_STEP
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Expected a loopback test port')
  const socket = (destination: string) => {
    if (destination !== url) throw Error('Unexpected destination')
    return new WebSocket('ws://127.0.0.1:' + port + '/events')
  }
  const credential: Event = JSON.parse(readFileSync(join(dir, 'credential.json'), 'utf8'))
  const known = verifyPersonCredential(credential, now(), root.pubkey)
  const publish = (permission: Event, event: Event, factory = socket) => publishMlsKeeperInboxDeposit({
    box, keeper: keeper.pubkey, permission, event, current: live, beforePublish: async () => {},
    authenticate: request => device.signEvent({ kind: 22242, created_at: now(), content: '',
      tags: [['relay', url], ['challenge', request.challenge]] }),
  }, factory)
  const page = async () => {
    const result = await readMlsKeeperInboxPage({
      relay: { url, read: true, write: false, circle: true }, keeper: keeper.pubkey,
      since: now() - 9 * 86400, until: now(), current: live, authentication: keeper,
    }, socket, 5000, now, () => 'keeper-lab')
    expect(result.complete).toBe(true)
    return result.events
  }
  const retained = join(dir, 'web-retry.json')
  if (step === 'write') {
    const time = now()
    const permit = (status: string, created_at: number) => keeper.signEvent({ kind: 24242, created_at, content: '',
      tags: [['t', 'keeper-inbox-deposit'], ['server', url], ['device', device.pubkey], ['grant', '01'.repeat(16)],
        ['expiration', String(time + 21600)], ['status', status]] })
    const permission = await permit('active', time), terminal = await permit('revoked', time + 1)
    const signed = await root.signEvent({ kind: 5, created_at: time, tags: [['e', known.id]], content: 'device revoked' })
    const wrap = await sealCredentialTombstone(root, keeper.pubkey, known, signed, time, live)
    writeFileSync(retained, JSON.stringify({ permission, terminal, wrap }), { flag: 'wx', mode: 0o600 })
    await expect(publish(permission, wrap)).rejects.toThrow('not confirmed')
    await publishKeeperInboxPermission(permission, keeper, live, socket)
    let dropped = false
    await expect(publish(permission, wrap, destination => {
      const ws = socket(destination)
      ws.addEventListener('message', message => {
        const frame = JSON.parse(message.data)
        if (frame[0] === 'OK' && frame[1] === wrap.id && frame[2] === true) {
          dropped = true
          message.stopImmediatePropagation()
          ws.close()
        }
      })
      return ws
    })).rejects.toThrow('not confirmed')
    expect(dropped).toBe(true)
    return
  }
  const { permission, terminal, wrap }: { permission: Event; terminal: Event; wrap: Event } =
    JSON.parse(readFileSync(retained, 'utf8'))
  if (step === 'retry') {
    expect((await page()).map(e => e.id)).toEqual([wrap.id])
    await publish(permission, wrap)
    expect((await page()).map(e => e.id)).toEqual([wrap.id])
    // The same inbox carries a member's request, with no deletion authority.
    const createdAt = now()
    const request = await wrapVmlsRevocationRequest(root, { sender: root.pubkey, keeper: keeper.pubkey,
      device: known.device, sessions: ['d1'.repeat(32)], boxes: [box], createdAt, expiration: createdAt + 3600 })
    await publish(permission, request)
    expect((await page()).map(e => e.id).sort()).toEqual([wrap.id, request.id].sort())
    return
  }
  if (step === 'read') {
    const received = await page()
    expect(received).toHaveLength(3)
    const others = received.filter(e => e.id !== wrap.id)
    expect(others).toHaveLength(2)
    const deletions = await Promise.all(others.map(e => openCredentialTombstone(e, keeper, known, now(), live)))
    const requests = await Promise.all(others.map(e => unwrapVmlsRevocationRequest(e, keeper, now(), live)))
    expect(deletions.filter(Boolean)).toMatchObject([{ kind: 5, pubkey: root.pubkey, tags: [['e', known.id]], content: '' }])
    expect(requests.filter(Boolean)).toMatchObject([{ sender: root.pubkey, keeper: keeper.pubkey, device: known.device,
      sessions: ['d1'.repeat(32)], boxes: [box] }])
    expect(others.every((_, i) => Boolean(deletions[i]) !== Boolean(requests[i]))).toBe(true)
    await publishKeeperInboxPermission(terminal, keeper, live, socket)
  } else {
    expect(step).toBe('revoked')
    await expect(publishKeeperInboxPermission(permission, keeper, live, socket)).rejects.toThrow('not node-acknowledged')
  }
  await expect(publish(permission, wrap)).rejects.toThrow('not confirmed')
  expect(await page()).toHaveLength(3)
}, 60000)
