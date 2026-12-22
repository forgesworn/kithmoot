import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { createServer as createTcpServer } from 'node:net'
import { describe, expect, it } from 'vitest'
import { generateSecretKey, getPublicKey, finalizeEvent } from 'nostr-tools/pure'
import { bytesToHex } from '@noble/hashes/utils'
import { encryptEnvelope, decryptEnvelope } from '@forgesworn/context/blossom'
import {
  signStorageDelegation,
  signStorageDelegationRevocation,
  signStorageDeviceProof,
} from '../delegated-storage-grants.js'
import { DelegatedStorageKeeper, type DelegatedKeeperStore, type KithVerificationStatus } from './delegated-grant-keeper.js'

function memoryStore(): DelegatedKeeperStore & { data?: string } {
  const box: { data?: string } = {}
  return {
    get data() { return box.data },
    async load() { return box.data },
    async save(json: string) { box.data = json },
  }
}

async function freePort(): Promise<number> {
  const s = createTcpServer()
  await new Promise<void>(resolve => s.listen(0, '127.0.0.1', resolve))
  const port = (s.address() as { port: number }).port
  await new Promise<void>(resolve => s.close(() => resolve()))
  return port
}

function blossomAuth(sk: Uint8Array, action: 'upload' | 'get' | 'delete', hash: string, server: string, now: number): string {
  const event = finalizeEvent({
    kind: 24242,
    created_at: now - 1,
    tags: [['t', action], ['x', hash], ['server', server], ['expiration', String(now + 60)]],
    content: `${action} ${hash}`,
  }, sk)
  return 'Nostr ' + Buffer.from(JSON.stringify(event)).toString('base64url')
}

describe('delegated storage grant keeper', () => {
  it('enrols devices offline, enforces ceilings/bystanders/expiry, and revokes contact, device and keeper separately', async () => {
    let now = 1_800_000_000
    const authoritySk = generateSecretKey()
    const authority = getPublicKey(authoritySk)
    const keeperSk = generateSecretKey()
    const keeperPk = getPublicKey(keeperSk)
    const ownerPk = getPublicKey(generateSecretKey())
    const contactSk = generateSecretKey()
    const contactPk = getPublicKey(contactSk)
    const bystanderSk = generateSecretKey()
    const device1 = getPublicKey(generateSecretKey())
    const device2 = getPublicKey(generateSecretKey())
    const device3 = getPublicKey(generateSecretKey())
    const roomId = 'cc'.repeat(32)
    const server = 'storage.example'

    let kithStatus: KithVerificationStatus = 'allow'
    let nodeOnline = true
    const posted: unknown[] = []
    const store = memoryStore()

    const openKeeper = () => DelegatedStorageKeeper.open({
      keeperSk,
      nodeOrigins: { [server]: `https://${server}` },
      verifyKith: () => kithStatus,
      store,
      now: () => now,
      fetch: (async (_input: unknown, init?: RequestInit) => {
        if (!nodeOnline) throw new Error('node unreachable')
        posted.push(JSON.parse(String(init?.body)))
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }) as typeof fetch,
    })

    const keeper = await openKeeper()
    const delegation = signStorageDelegation({
      authoritySk,
      delegation: {
        delegationId: 'aa'.repeat(16),
        roomId,
        server,
        keeper: keeperPk,
        owner: ownerPk,
        contact: contactPk,
        scopes: ['upload', 'get', 'delete'],
        maxDeviceBytes: '100000',
        maxRoomBytes: '150000',
        maxGrantSeconds: 3600,
        issuedAt: now,
        expiresAt: now + 7200,
      },
    })
    await keeper.registerDelegation(authority, delegation)

    const proof = (device: string, sk = contactSk, cid = contactPk, rid = roomId) => signStorageDeviceProof({
      contactSk: sk,
      proof: { delegationId: delegation.delegationId, roomId: rid, server, contact: cid, device, issuedAt: now, expiresAt: now + 600 },
    })

    // 1. Enrol first device while owner is offline.
    const r1 = await keeper.enrolOrRenew({ delegationId: delegation.delegationId, proof: proof(device1), requestedBytes: '80000', requestedSeconds: 3600 })
    expect(r1.ok).toBe(true)
    if (!r1.ok) throw new Error('expected ok')
    expect(r1.postedToNode).toBe(true)

    // 2. Reject same-named bystander (wrong contact key).
    expect(await keeper.enrolOrRenew({
      delegationId: delegation.delegationId,
      proof: proof(device2, bystanderSk, getPublicKey(bystanderSk)),
    })).toMatchObject({ ok: false, code: 'invalid-device-proof' })

    // 3. Reject stale Signet verification.
    kithStatus = 'wait'
    expect(await keeper.enrolOrRenew({ delegationId: delegation.delegationId, proof: proof(device2), requestedBytes: '50000' }))
      .toMatchObject({ ok: false, code: 'kith-stale' })
    kithStatus = 'allow'

    // 4. Reject exceeding room ceiling (80k + 80k > 150k), allow within ceiling (80k + 70k <= 150k).
    expect(await keeper.enrolOrRenew({ delegationId: delegation.delegationId, proof: proof(device2), requestedBytes: '80000' }))
      .toMatchObject({ ok: false, code: 'room-bytes-exceeded' })
    const r2 = await keeper.enrolOrRenew({ delegationId: delegation.delegationId, proof: proof(device2), requestedBytes: '70000', requestedSeconds: 3600 })
    expect(r2.ok).toBe(true)

    // 5. Renew near expiry: grant expiration is hard-capped at delegation.expiresAt (cannot extend invitation).
    now += 5400 // only 1800 s left before delegation.expiresAt
    const renewed = await keeper.enrolOrRenew({ delegationId: delegation.delegationId, proof: proof(device2), requestedBytes: '70000', requestedSeconds: 3600 })
    expect(renewed.ok).toBe(true)
    if (renewed.ok) {
      const expTag = renewed.grant.tags.find(t => t[0] === 'expiration')?.[1]
      expect(Number(expTag)).toBe(delegation.expiresAt)
    }

    // 6. Remove device1 while node is temporarily offline, restart keeper, flush pending revocation, reject replay.
    nodeOnline = false
    const devRev = signStorageDelegationRevocation({
      authoritySk,
      revocation: { roomId, server, delegationId: delegation.delegationId, keeper: keeperPk, device: device1, reason: 'device-removed', revokedAt: now },
    })
    const revOut = await keeper.applyRevocation(authority, devRev)
    expect(revOut.pendingPosts).toBe(1)

    const restarted = await openKeeper()
    // Replaying the old device1 grant after restart is rejected.
    expect(restarted.acceptsGrantReplay(r1.grant)).toBe(false)
    // Node recovers -> queued revocation delivers cleanly.
    nodeOnline = true
    expect(await restarted.flushPendingRevocations()).toEqual({ delivered: 1, remaining: 0 })
    // Device1 stays blocked; device2 still works until revoked.
    expect(await restarted.enrolOrRenew({ delegationId: delegation.delegationId, proof: proof(device1), requestedBytes: '50000' }))
      .toMatchObject({ ok: false, code: 'device-revoked' })

    // 7. Revoke/replace keeper for room+server -> emits reset and blocks future enrolments.
    const keeperRev = signStorageDelegationRevocation({
      authoritySk,
      revocation: { roomId, server, keeper: keeperPk, reason: 'keeper-replaced', revokedAt: now + 1 },
    })
    const replaced = await restarted.applyRevocation(authority, keeperRev)
    expect(replaced.revokedGrants.some(e => e.tags.some(t => t[0] === 't' && t[1] === 'reset'))).toBe(true)
    expect(await restarted.enrolOrRenew({ delegationId: delegation.delegationId, proof: proof(device3), requestedBytes: '10000' }))
      .toMatchObject({ ok: false, code: 'keeper-revoked' })
  })

  const wildbloomdBin = process.env.WILDBLOOMD_BINARY ?? process.env.E2E_WILDBLOOMD_BINARY ?? ''
  it.skipIf(!wildbloomdBin || !existsSync(wildbloomdBin))('exercises real wildbloomd group mode end-to-end: offline enrol, encrypted upload/get, revoke, outage & keeper swap', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kithmoot-delegated-wb-'))
    const port = await freePort()
    const origin = `http://127.0.0.1:${port}`
    const serverHost = '127.0.0.1'
    const ownerNodeSk = generateSecretKey()
    const ownerNodePk = getPublicKey(ownerNodeSk)
    const authoritySk = generateSecretKey()
    const authorityPk = getPublicKey(authoritySk)
    const keeper1Sk = generateSecretKey()
    const keeper1Pk = getPublicKey(keeper1Sk)
    const keeper2Sk = generateSecretKey()
    const keeper2Pk = getPublicKey(keeper2Sk)
    const contactSk = generateSecretKey()
    const contactPk = getPublicKey(contactSk)
    const device1Sk = generateSecretKey()
    const device1Pk = getPublicKey(device1Sk)
    const device2Sk = generateSecretKey()
    const device2Pk = getPublicKey(device2Sk)
    const roomA = '12'.repeat(32)
    const roomB = '34'.repeat(32)

    const child = spawn(wildbloomdBin, [
      '--bind', `127.0.0.1:${port}`,
      '--data-dir', dir,
      '--public-url', origin,
      '--server-name', serverHost,
      '--group-mode',
      '--no-tor',
      '--allow-pubkey', ownerNodePk,
      '--group-keeper', `${keeper1Pk}:5242880:${roomA}+${roomB}`,
      '--group-keeper', `${keeper2Pk}:5242880:${roomA}`,
    ], { stdio: ['ignore', 'pipe', 'pipe'] })

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('wildbloomd did not start in time')), 10_000)
        const probe = async () => {
          while (true) {
            try {
              const r = await fetch(`${origin}/${'0'.repeat(64)}`, { method: 'HEAD' })
              if (r.status === 401 || r.status === 404) { clearTimeout(timer); resolve(); return }
            } catch { /* retry */ }
            await new Promise(r => setTimeout(r, 100))
          }
        }
        child.once('exit', code => { clearTimeout(timer); reject(new Error(`wildbloomd exited early: ${code}`)) })
        void probe()
      })

      const now = () => Math.floor(Date.now() / 1000)
      const store1 = memoryStore()
      const keeper1 = await DelegatedStorageKeeper.open({
        keeperSk: keeper1Sk,
        nodeOrigins: { [serverHost]: origin },
        verifyKith: () => 'allow',
        store: store1,
        now,
      })

      const delA = signStorageDelegation({
        authoritySk,
        delegation: {
          delegationId: 'ab'.repeat(16),
          roomId: roomA,
          server: serverHost,
          keeper: keeper1Pk,
          owner: ownerNodePk,
          contact: contactPk,
          scopes: ['upload', 'get', 'delete'],
          maxDeviceBytes: '2097152',
          maxRoomBytes: '4194304',
          maxGrantSeconds: 3600,
          issuedAt: now() - 5,
          expiresAt: now() + 7200,
        },
      })
      const delB = signStorageDelegation({
        authoritySk,
        delegation: {
          delegationId: 'cd'.repeat(16),
          roomId: roomB,
          server: serverHost,
          keeper: keeper1Pk,
          owner: ownerNodePk,
          contact: contactPk,
          scopes: ['upload', 'get', 'delete'],
          maxDeviceBytes: '2097152',
          maxRoomBytes: '4194304',
          maxGrantSeconds: 3600,
          issuedAt: now() - 5,
          expiresAt: now() + 7200,
        },
      })
      await keeper1.registerDelegation(authorityPk, delA)
      await keeper1.registerDelegation(authorityPk, delB)

      const proof1 = signStorageDeviceProof({
        contactSk,
        proof: { delegationId: delA.delegationId, roomId: roomA, server: serverHost, contact: contactPk, device: device1Pk, issuedAt: now() - 2, expiresAt: now() + 600 },
      })
      const proof2 = signStorageDeviceProof({
        contactSk,
        proof: { delegationId: delA.delegationId, roomId: roomA, server: serverHost, contact: contactPk, device: device2Pk, issuedAt: now() - 2, expiresAt: now() + 600 },
      })
      const roomBDeviceSk = generateSecretKey()
      const roomBDevicePk = getPublicKey(roomBDeviceSk)
      const proofB = signStorageDeviceProof({
        contactSk,
        proof: { delegationId: delB.delegationId, roomId: roomB, server: serverHost, contact: contactPk, device: roomBDevicePk, issuedAt: now() - 2, expiresAt: now() + 600 },
      })

      // Enrol device1 & device2 in roomA and roomBDevice in roomB.
      expect((await keeper1.enrolOrRenew({ delegationId: delA.delegationId, proof: proof1 }))).toMatchObject({ ok: true, postedToNode: true })
      expect((await keeper1.enrolOrRenew({ delegationId: delA.delegationId, proof: proof2 }))).toMatchObject({ ok: true, postedToNode: true })
      expect((await keeper1.enrolOrRenew({ delegationId: delB.delegationId, proof: proofB }))).toMatchObject({ ok: true, postedToNode: true })

      // Encrypted voice note uploaded by device1, authenticated-fetched & decrypted by device2 (keeper offline / not involved in reads!).
      const voiceBytes = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 1, 2, 3, 4, 5, 6, 7, 8])
      const sealed = encryptEnvelope(voiceBytes, { name: 'Voice note.ogg', type: 'audio/ogg' })
      const up = await fetch(`${origin}/upload`, {
        method: 'PUT',
        headers: {
          authorization: blossomAuth(device1Sk, 'upload', sealed.sha256, serverHost, now()),
          'content-type': 'application/vnd.forgesworn.encrypted',
          'x-sha-256': sealed.sha256,
        },
        body: Buffer.from(sealed.envelope),
      })
      expect([200, 201]).toContain(up.status)

      // Unauthenticated read is refused (closed group mode).
      expect((await fetch(`${origin}/${sealed.sha256}`)).status).toBe(401)

      // Device2 fetches with BUD-11 t=get and decrypts identical voice note.
      const dl = await fetch(`${origin}/${sealed.sha256}`, {
        headers: { authorization: blossomAuth(device2Sk, 'get', sealed.sha256, serverHost, now()) },
      })
      expect(dl.status).toBe(200)
      const downloaded = new Uint8Array(await dl.arrayBuffer())
      expect(decryptEnvelope(downloaded, sealed.key).source).toEqual(voiceBytes)

      // RoomB device cannot read RoomA's blob (wildbloomd returns 404 to avoid existence oracle across rooms).
      const crossRoom = await fetch(`${origin}/${sealed.sha256}`, {
        headers: { authorization: blossomAuth(roomBDeviceSk, 'get', sealed.sha256, serverHost, now()) },
      })
      expect([403, 404]).toContain(crossRoom.status)

      // Revoke device1 at wildbloomd -> device1 upload refused, device2 & roomB keep working.
      const rev1 = signStorageDelegationRevocation({
        authoritySk,
        revocation: { roomId: roomA, server: serverHost, delegationId: delA.delegationId, keeper: keeper1Pk, device: device1Pk, reason: 'device-removed', revokedAt: now() },
      })
      await keeper1.applyRevocation(authorityPk, rev1)

      const second = encryptEnvelope(new Uint8Array([9, 8, 7]), { name: 'after-revoke.txt', type: 'text/plain' })
      const refusedUpload = await fetch(`${origin}/upload`, {
        method: 'PUT',
        headers: {
          authorization: blossomAuth(device1Sk, 'upload', second.sha256, serverHost, now()),
          'content-type': 'application/vnd.forgesworn.encrypted',
          'x-sha-256': second.sha256,
        },
        body: Buffer.from(second.envelope),
      })
      expect(refusedUpload.status).toBe(403)

      // Replace keeper1 with keeper2 on roomA without changing roomA or authorityPk; roomB keeps working.
      const swapRev = signStorageDelegationRevocation({
        authoritySk,
        revocation: { roomId: roomA, server: serverHost, keeper: keeper1Pk, reason: 'keeper-replaced', revokedAt: now() },
      })
      await keeper1.applyRevocation(authorityPk, swapRev)

      const keeper2 = await DelegatedStorageKeeper.open({
        keeperSk: keeper2Sk,
        nodeOrigins: { [serverHost]: origin },
        verifyKith: () => 'allow',
        store: memoryStore(),
        now,
      })
      const delA2 = signStorageDelegation({
        authoritySk,
        delegation: {
          delegationId: 'ef'.repeat(16),
          roomId: roomA,
          server: serverHost,
          keeper: keeper2Pk,
          owner: ownerNodePk,
          contact: contactPk,
          scopes: ['upload', 'get', 'delete'],
          maxDeviceBytes: '2097152',
          maxRoomBytes: '4194304',
          maxGrantSeconds: 3600,
          issuedAt: now() - 1,
          expiresAt: now() + 7200,
        },
      })
      await keeper2.registerDelegation(authorityPk, delA2)
      const freshDevSk = generateSecretKey()
      const freshDevPk = getPublicKey(freshDevSk)
      const freshProof = signStorageDeviceProof({
        contactSk,
        proof: { delegationId: delA2.delegationId, roomId: roomA, server: serverHost, contact: contactPk, device: freshDevPk, issuedAt: now() - 1, expiresAt: now() + 600 },
      })
      expect(await keeper2.enrolOrRenew({ delegationId: delA2.delegationId, proof: freshProof })).toMatchObject({ ok: true, postedToNode: true })
      const upAfterSwap = await fetch(`${origin}/upload`, {
        method: 'PUT',
        headers: {
          authorization: blossomAuth(freshDevSk, 'upload', second.sha256, serverHost, now()),
          'content-type': 'application/vnd.forgesworn.encrypted',
          'x-sha-256': second.sha256,
        },
        body: Buffer.from(second.envelope),
      })
      expect([200, 201]).toContain(upAfterSwap.status)

      // RoomB keeps working unaffected by RoomA's keeper replacement.
      const roomBFile = encryptEnvelope(new Uint8Array([42, 43]), { name: 'room-b.txt', type: 'text/plain' })
      const roomBUpload = await fetch(`${origin}/upload`, {
        method: 'PUT',
        headers: {
          authorization: blossomAuth(roomBDeviceSk, 'upload', roomBFile.sha256, serverHost, now()),
          'content-type': 'application/vnd.forgesworn.encrypted',
          'x-sha-256': roomBFile.sha256,
        },
        body: Buffer.from(roomBFile.envelope),
      })
      expect([200, 201]).toContain(roomBUpload.status)
    } finally {
      child.kill('SIGTERM')
      await rm(dir, { recursive: true, force: true })
    }
  }, 30_000)
})
