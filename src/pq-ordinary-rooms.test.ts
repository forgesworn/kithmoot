import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils'
import { sha256 } from '@noble/hashes/sha2'
import { base64urlnopad } from '@scure/base'
import { generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import {
  KINDS,
  RoomSession,
  createDeviceCredential,
  createPairingCode,
  credentialPqSeal,
  decodeEpochGrant,
  decodeEpochRequest,
  decodeInvitationRequest,
  decodeMemberEpochGrant,
  decodeMemberEpochRequest,
  decodeRekeyEvent,
  decodeRekeyShardEvent,
  decodeRoomAdmissionGrant,
  decodeRosterEvent,
  deriveRoom,
  encodeEpochGrant,
  encodeEpochRequest,
  encodeInvitationGrant,
  encodeInvitationRequest,
  encodeMemberEpochGrant,
  encodeMemberEpochRequest,
  encodeRekeyEvents,
  encodeRosterEvent,
  generatePqSealKey,
  generateRoomSecret,
  generateSealKey,
  hostMemberEpochDesk,
  hostPairing,
  hostRoomEpoch,
  initPqWasm,
  localIdentity,
  mlKem768Decaps,
  mlKem768DecapsFromSeed,
  mlKem768Encaps,
  mlKem768KeygenFromSeed,
  openSealed,
  pqBackend,
  pqSealCommitment,
  pqSealFromSeed,
  readRekeyCommit,
  requestPairing,
  sealTo,
  verifiedPqSealEk,
} from './index.js'
import { localPeerCrypt, openInvite, PQ_DM_PREFIX, sealInvite, type PeerCrypt } from './dm.js'
import { encodeRoomLink } from './link.js'
import { SimRelay, SimTransport } from '../test/sim-relay.js'

function withStubbedRandomness<T>(draws: readonly Uint8Array[], fn: () => T): T {
  let idx = 0
  const orig = crypto.getRandomValues.bind(crypto)
  crypto.getRandomValues = ((buf: ArrayBufferView) => {
    const src = draws[idx++]
    if (!src) throw new Error(`unexpected random draw #${idx}`)
    const out = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    out.set(src.subarray(0, out.length))
    return buf
  }) as typeof crypto.getRandomValues
  try {
    return fn()
  } finally {
    crypto.getRandomValues = orig
  }
}

const here = dirname(fileURLToPath(import.meta.url))
const pqVectorDoc = JSON.parse(readFileSync(join(here, '..', 'vectors', 'pq-seal-vectors.json'), 'utf8'))
const pqVectors = pqVectorDoc.groups.pqSeal as any[]
const vec = (name: string) => pqVectors.find((v) => v.name === name)!
const draws = (arr: string[]) => arr.map(hexToBytes)
const plain = (e: Event) => ({
  id: e.id, pubkey: e.pubkey, created_at: e.created_at, kind: e.kind, tags: e.tags, content: e.content, sig: e.sig,
})

const NOW = 1_800_000_000
const TIMING = { heartbeatIntervalMs: 100_000, sweepIntervalMs: 100_000, credentialTtlSeconds: 3600 }

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise<void>((r) => setTimeout(r, 10))
}

describe('Phase 4 post-quantum ordinary rooms in kithmoot', () => {
  it('reproduces all pq-seal-vectors.json cases through kithmoot re-exports', async () => {
    expect(await initPqWasm()).toBe(true)
    expect(pqBackend()).toBe('wasm')

    const kat = vec('mlkem768-kat')
    const kp = mlKem768KeygenFromSeed(hexToBytes(kat.input.dHex), hexToBytes(kat.input.zHex))
    expect(base64urlnopad.encode(kp.ek)).toBe(kat.output.ekBase64)
    expect(pqSealCommitment(kp.ek)).toBe(kat.output.ekSha256)
    expect(bytesToHex(sha256(kp.dk))).toBe(kat.output.dkSha256)
    const enc = mlKem768Encaps(kp.ek, hexToBytes(kat.input.mHex))
    expect(base64urlnopad.encode(enc.ct)).toBe(kat.output.ctBase64)
    expect(bytesToHex(enc.ss)).toBe(kat.output.ssHex)
    expect(bytesToHex(mlKem768Decaps(kp.dk, enc.ct))).toBe(kat.output.ssHex)
    const badCt = enc.ct.slice()
    badCt[kat.input.mutatedCtByteIndex] ^= kat.input.mutatedCtXorMask
    expect(bytesToHex(mlKem768DecapsFromSeed(new Uint8Array([...hexToBytes(kat.input.dHex), ...hexToBytes(kat.input.zHex)]), badCt))).toBe(kat.output.rejectedSsHex)

    const sealVec = vec('hybrid-seal-and-credential-pqseal')
    const pqKey = pqSealFromSeed(hexToBytes(sealVec.input.pqSeedHex))
    expect(credentialPqSeal(sealVec.input.credential)).toBe(sealVec.output.pqSealCommitment)
    const sealed = withStubbedRandomness(draws(sealVec.input.randomHex), () =>
      sealTo(
        sealVec.input.plaintext,
        hexToBytes(sealVec.input.senderSkHex),
        sealVec.input.credential.tags.find((t: string[]) => t[0] === 'device')[1],
        sealVec.input.credential,
        { pqSeal: pqKey.ek },
      ),
    )
    expect(sealed).toBe(sealVec.output.sealed)
    expect(openSealed(
      sealed,
      getPublicKey(hexToBytes(sealVec.input.senderSkHex)),
      hexToBytes(sealVec.input.deviceSkHex),
      [hexToBytes(sealVec.input.sealSkHex)],
      [{ pqSeed: hexToBytes(sealVec.input.pqSeedHex), sealSk: hexToBytes(sealVec.input.sealSkHex) }],
    )).toBe(sealVec.input.plaintext)

    const rekeyVec = vec('pq-rekey-1462')
    const rkRoom = deriveRoom(hexToBytes(rekeyVec.input.roomSecretHex))
    const rkDeviceSk = hexToBytes(rekeyVec.input.deviceSkHex)
    const [rkEvent] = withStubbedRandomness(draws(rekeyVec.input.randomHex), () =>
      encodeRekeyEvents({
        roomId: rkRoom.roomId,
        authoritySk: hexToBytes(rekeyVec.input.authoritySkHex),
        current: { epoch: 0, id: rkRoom.roomId, key: rkRoom.roomKey },
        next: { epoch: rekeyVec.input.nextEpoch, secret: hexToBytes(rekeyVec.input.nextSecretHex) },
        recipients: [{ device: getPublicKey(rkDeviceSk), credential: rekeyVec.input.credential, pqSeal: pqSealFromSeed(hexToBytes(rekeyVec.input.pqSeedHex)).ek }],
        removed: [],
        commit: true,
        now: rekeyVec.input.now,
      }),
    )
    expect(plain(rkEvent!)).toEqual(rekeyVec.output.event)
    const rkNotice = decodeRekeyEvent(rkEvent!, {
      roomId: rkRoom.roomId,
      authority: getPublicKey(hexToBytes(rekeyVec.input.authoritySkHex)),
      current: { epoch: 0, id: rkRoom.roomId, key: rkRoom.roomKey },
      deviceSk: rkDeviceSk,
      sealSks: [hexToBytes(rekeyVec.input.sealSkHex)],
      pqSealKeys: [{ pqSeed: hexToBytes(rekeyVec.input.pqSeedHex), sealSk: hexToBytes(rekeyVec.input.sealSkHex) }],
    })
    expect(rkNotice?.sealedMode).toBe('pq-hybrid')
    expect(bytesToHex(rkNotice!.secret!)).toBe(rekeyVec.input.nextSecretHex)

    const splitVec = vec('pq-split-rekey-1466')
    const spRoom = deriveRoom(hexToBytes(splitVec.input.roomSecretHex))
    const spAuthSk = hexToBytes(splitVec.input.authoritySkHex)
    const spEvents = withStubbedRandomness(draws(splitVec.input.randomHex), () =>
      encodeRekeyEvents({
        roomId: spRoom.roomId,
        authoritySk: spAuthSk,
        current: { epoch: 0, id: spRoom.roomId, key: spRoom.roomKey },
        next: { epoch: splitVec.input.nextEpoch, secret: hexToBytes(splitVec.input.nextSecretHex) },
        recipients: [
          {
            device: getPublicKey(hexToBytes(splitVec.input.device1SkHex)),
            credential: splitVec.input.credential1,
            pqSeal: pqSealFromSeed(hexToBytes(splitVec.input.pq1SeedHex)).ek,
          },
          {
            device: getPublicKey(hexToBytes(splitVec.input.device2SkHex)),
            credential: splitVec.input.credential2,
            pqSeal: pqSealFromSeed(hexToBytes(splitVec.input.pq2SeedHex)).ek,
          },
        ],
        removed: [],
        commit: true,
        now: splitVec.input.now,
        maxBytes: splitVec.input.maxBytes,
      }),
    )
    expect(plain(spEvents[0]!)).toEqual(splitVec.output.primaryEvent)
    expect(plain(spEvents[1]!)).toEqual(splitVec.output.shardEvent)
    const shard = decodeRekeyShardEvent(spEvents[1]!, {
      roomId: spRoom.roomId,
      authority: getPublicKey(spAuthSk),
      current: { epoch: 0, id: spRoom.roomId, key: spRoom.roomKey },
      deviceSk: hexToBytes(splitVec.input.device2SkHex),
      sealSks: [hexToBytes(splitVec.input.seal2SkHex)],
      pqSealKeys: [{ pqSeed: hexToBytes(splitVec.input.pq2SeedHex), sealSk: hexToBytes(splitVec.input.seal2SkHex) }],
      primaryId: spEvents[0]!.id,
      expectedCommit: readRekeyCommit(spEvents[0]!, {
        roomId: spRoom.roomId,
        authority: getPublicKey(spAuthSk),
        current: { epoch: 0, id: spRoom.roomId, key: spRoom.roomKey },
      }),
    })
    expect(shard?.sealedMode).toBe('pq-hybrid')
    expect(bytesToHex(shard!.secret!)).toBe(splitVec.input.nextSecretHex)

    const epVec = vec('pq-epoch-request-grant')
    const epRoom = deriveRoom(hexToBytes(epVec.input.roomSecretHex))
    const epReq = withStubbedRandomness(draws(epVec.input.requestRandomHex), () =>
      encodeEpochRequest({
        roomId: epRoom.roomId,
        authority: getPublicKey(hexToBytes(epVec.input.authoritySkHex)),
        deviceSk: hexToBytes(epVec.input.deviceSkHex),
        roomKey: epRoom.roomKey,
        credential: epVec.input.credential,
        pqSeal: pqSealFromSeed(hexToBytes(epVec.input.pqSeedHex)).ek,
        now: epVec.input.requestNow,
      }),
    )
    expect(plain(epReq)).toEqual(epVec.output.requestEvent)
    const epDecodedReq = decodeEpochRequest(epReq, {
      roomId: epRoom.roomId,
      authoritySk: hexToBytes(epVec.input.authoritySkHex),
      roomKey: epRoom.roomKey,
      now: epVec.input.requestNow,
    })
    const epGrant = withStubbedRandomness(draws(epVec.input.grantRandomHex), () =>
      encodeEpochGrant({
        roomId: epRoom.roomId,
        authoritySk: hexToBytes(epVec.input.authoritySkHex),
        device: getPublicKey(hexToBytes(epVec.input.deviceSkHex)),
        request: epReq.id,
        now: epVec.input.grantNow,
        epoch: { epoch: epVec.input.epoch, secret: hexToBytes(epVec.input.epochSecretHex) },
        removed: [],
        credential: epVec.input.credential,
        pqSeal: epDecodedReq!.pqSeal,
      }),
    )
    expect(plain(epGrant)).toEqual(epVec.output.grantEvent)
    const epDecodedGrant = decodeEpochGrant(epGrant, {
      roomId: epRoom.roomId,
      authority: getPublicKey(hexToBytes(epVec.input.authoritySkHex)),
      deviceSk: hexToBytes(epVec.input.deviceSkHex),
      sealSks: [hexToBytes(epVec.input.sealSkHex)],
      pqSealKeys: [{ pqSeed: hexToBytes(epVec.input.pqSeedHex), sealSk: hexToBytes(epVec.input.sealSkHex) }],
      request: epReq.id,
      now: epVec.input.grantNow,
    })
    expect(epDecodedGrant && !epDecodedGrant.refused && 'secret' in epDecodedGrant.epoch && bytesToHex(epDecodedGrant.epoch.secret)).toBe(epVec.input.epochSecretHex)

    const mVec = vec('pq-member-epoch-request-grant')
    const mRoom = deriveRoom(hexToBytes(mVec.input.roomSecretHex))
    const mAuth = getPublicKey(hexToBytes(mVec.input.authoritySkHex))
    const mReq = withStubbedRandomness(draws(mVec.input.requestRandomHex), () =>
      encodeMemberEpochRequest({
        roomId: mRoom.roomId,
        authority: mAuth,
        deviceSk: hexToBytes(mVec.input.deviceSkHex),
        roomKey: mRoom.roomKey,
        credential: mVec.input.credential,
        pqSeal: pqSealFromSeed(hexToBytes(mVec.input.pqSeedHex)).ek,
        have: 0,
        now: mVec.input.requestNow,
      }),
    )
    expect(plain(mReq)).toEqual(mVec.output.requestEvent)
    const mDecodedReq = decodeMemberEpochRequest(mReq, { roomId: mRoom.roomId, authority: mAuth, roomKey: mRoom.roomKey, now: mVec.input.requestNow })
    const mGrant = withStubbedRandomness(draws(mVec.input.grantRandomHex), () =>
      encodeMemberEpochGrant({
        roomId: mRoom.roomId,
        device: getPublicKey(hexToBytes(mVec.input.deviceSkHex)),
        request: mReq.id,
        epochs: [{ epoch: mVec.input.epoch, secret: hexToBytes(mVec.input.epochSecretHex) }],
        rekeys: [mVec.input.rekeyEvent],
        credential: mVec.input.credential,
        pqSeal: mDecodedReq!.pqSeal,
        now: mVec.input.grantNow,
      }),
    )
    expect(plain(mGrant)).toEqual(mVec.output.grantEvent)
    const mDecodedGrant = decodeMemberEpochGrant(mGrant, {
      roomId: mRoom.roomId,
      authority: mAuth,
      deviceSk: hexToBytes(mVec.input.deviceSkHex),
      sealSks: [hexToBytes(mVec.input.sealSkHex)],
      pqSealKeys: [{ pqSeed: hexToBytes(mVec.input.pqSeedHex), sealSk: hexToBytes(mVec.input.sealSkHex) }],
      requests: new Set([mReq.id]),
      current: { epoch: 0, id: mRoom.roomId, key: mRoom.roomKey },
      participant: mVec.input.credential.pubkey,
      now: mVec.input.grantNow,
    })
    expect(bytesToHex(mDecodedGrant!.epoch.secret)).toBe(mVec.input.epochSecretHex)

    const invVec = vec('pq-invitation-0rtt')
    const inv = { bearer: hexToBytes(invVec.input.bearerHex), inviter: getPublicKey(hexToBytes(invVec.input.inviterSkHex)) }
    const invReq = withStubbedRandomness(draws(invVec.input.requestRandomHex), () =>
      encodeInvitationRequest({
        invitation: inv,
        requesterSk: hexToBytes(invVec.input.requesterSkHex),
        now: invVec.input.requestNow,
        name: 'Rowan',
        pqEk: pqSealFromSeed(hexToBytes(invVec.input.ephPqSeedHex)).ek,
      }),
    )
    expect(plain(invReq)).toEqual(invVec.output.requestEvent)
    const invDecReq = decodeInvitationRequest(invReq, { invitation: inv, now: invVec.input.requestNow })
    const invGrant = withStubbedRandomness(draws(invVec.input.grantRandomHex), () =>
      encodeInvitationGrant({
        invitation: inv,
        inviterSk: hexToBytes(invVec.input.inviterSkHex),
        requester: invDecReq!.device,
        request: invDecReq!.request,
        roomSecret: hexToBytes(invVec.input.roomSecretHex),
        now: invVec.input.grantNow,
        pqEk: invDecReq!.pqEk,
      }),
    )
    expect(plain(invGrant)).toEqual(invVec.output.grantEvent)
    const adm = decodeRoomAdmissionGrant(invGrant, {
      invitation: inv,
      requesterSk: hexToBytes(invVec.input.requesterSkHex),
      request: invDecReq!.request,
      now: invVec.input.grantNow,
      pqSeed: hexToBytes(invVec.input.ephPqSeedHex),
    })
    expect(bytesToHex(adm!.secret)).toBe(invVec.input.roomSecretHex)
  })

  it('mints pqseal credentials, advertises pqSeal, rekeys with pq1., and resumes from stored pqSealKeys', async () => {
    const relay = new SimRelay({ replay: true })
    const secret = generateRoomSecret()
    const { roomId, roomKey } = deriveRoom(secret)
    const aliceId = localIdentity(generateSecretKey())
    const aliceDevSk = generateSecretKey()
    const bobId = localIdentity(generateSecretKey())
    const bobDevSk = generateSecretKey()
    const bobSealKeys: Uint8Array[] = []
    const bobPqKeys: Array<{ pqSeed: Uint8Array; sealSk?: Uint8Array }> = []
    let bobCred: Awaited<ReturnType<typeof createDeviceCredential>> | undefined

    const alice = new RoomSession({
      transport: new SimTransport(relay),
      secret,
      deviceSk: aliceDevSk,
      identity: aliceId,
      authority: aliceId.pubkey,
      now: () => NOW,
      timing: TIMING,
    })
    const bob = new RoomSession({
      transport: new SimTransport(relay),
      secret,
      deviceSk: bobDevSk,
      identity: bobId,
      authority: aliceId.pubkey,
      now: () => NOW,
      timing: TIMING,
      onCredential: (cred, sealSk, pqSeed) => {
        bobCred = cred
        if (sealSk) bobSealKeys.push(sealSk)
        if (pqSeed) bobPqKeys.push({ pqSeed, ...(sealSk ? { sealSk } : {}) })
      },
    })

    await alice.join([], {})
    await bob.join([], {})
    await settle()

    expect(bobCred && credentialPqSeal(bobCred)).toMatch(/^[0-9a-f]{64}$/)
    expect(alice.pqSealFor(bob.device)).toBeDefined()
    expect(alice.pqProtection()).toMatchObject({ active: true, pqDevices: 2, totalDevices: 2 })

    // Rekey from epoch 0 to epoch 1: published copy must be pq1. hybrid
    const notice = await alice.rekey({ authoritySk: generateSecretKey() }).catch(() => null)
    expect(notice).toBeNull() // wrong authority rejected
    // Rekey using actual authority Sk: aliceId's key
    // Recreate with known authoritySk
    await alice.leave()
    await bob.leave()

    const authSk = generateSecretKey()
    const authId = localIdentity(authSk)
    const bob2SealKeys: Uint8Array[] = []
    const bob2PqKeys: Array<{ pqSeed: Uint8Array; sealSk?: Uint8Array }> = []
    let bob2Cred: typeof bobCred

    const relay2 = new SimRelay({ replay: true })
    const host = new RoomSession({
      transport: new SimTransport(relay2),
      secret,
      deviceSk: generateSecretKey(),
      identity: authId,
      authority: authId.pubkey,
      now: () => NOW,
      timing: TIMING,
    })
    const member = new RoomSession({
      transport: new SimTransport(relay2),
      secret,
      deviceSk: bobDevSk,
      identity: bobId,
      authority: authId.pubkey,
      now: () => NOW,
      timing: TIMING,
      onCredential: (cred, sealSk, pqSeed) => {
        bob2Cred = cred
        if (sealSk) bob2SealKeys.push(sealSk)
        if (pqSeed) bob2PqKeys.push({ pqSeed, ...(sealSk ? { sealSk } : {}) })
      },
    })
    await host.join([], {})
    await member.join([], {})
    await settle()

    const moved = await host.rekey({ authoritySk: authSk })
    await settle()
    expect(moved.epoch).toBe(1)
    expect(member.epoch).toBe(1)

    const rekeyEv = relay2.published.find((e) => e.kind === KINDS.ROOM_REKEY)!
    expect(rekeyEv).toBeDefined()
    // Ensure commitment mismatch fails closed on decodeRosterEvent
    const roguePq = generatePqSealKey()
    const tamperedRoster = encodeRosterEvent(
      {
        participant: bobId.pubkey,
        device: bob.device,
        credential: bob2Cred!,
        pqSeal: roguePq.ekBase64,
        tracks: [],
        claims: {},
        updatedAt: NOW + 1,
      },
      { roomId, roomKey, deviceSk: bobDevSk },
    )
    const decodedTampered = decodeRosterEvent(tamperedRoster, { roomId, roomKey, now: NOW + 1 })
    expect(decodedTampered?.pqSeal).toBeUndefined()
    expect(verifiedPqSealEk(roguePq.ekBase64, bob2Cred)).toBeUndefined()

    await member.leave()

    // Resume member from stored credential + pqSealKeys and follow a second rekey
    const resumed = new RoomSession({
      transport: new SimTransport(relay2),
      secret,
      deviceSk: bobDevSk,
      identity: bobId,
      authority: authId.pubkey,
      resume: bob2Cred,
      sealKeys: bob2SealKeys,
      pqSealKeys: bob2PqKeys,
      now: () => NOW + 10,
      timing: TIMING,
    })
    await resumed.join([], {})
    expect(resumed.epoch).toBe(1)
    await host.rekey({ authoritySk: authSk })
    await settle()
    expect(resumed.epoch).toBe(2)

    await host.leave()
    await resumed.leave()
  })

  it('splits large >40-device PQ rekeys across 1462 + 1466 shards and settles mixed rooms', async () => {
    const relay = new SimRelay({ replay: true })
    const secret = generateRoomSecret()
    const { roomId, roomKey } = deriveRoom(secret)
    const authSk = generateSecretKey()
    const authority = getPublicKey(authSk)
    const authId = localIdentity(authSk)

    // Pre-populate 42 PQ devices + 2 legacy classical devices in a large room via direct events
    const participant = localIdentity(generateSecretKey())
    const pqDevices: Array<{
      deviceSk: Uint8Array
      sealSk: Uint8Array
      pqSeed: Uint8Array
      cred: Awaited<ReturnType<typeof createDeviceCredential>>
      ekBase64: string
    }> = []
    for (let i = 0; i < 42; i++) {
      const deviceSk = generateSecretKey()
      const seal = generateSealKey()
      const pq = generatePqSealKey()
      const cred = await createDeviceCredential({
        identity: participant,
        devicePubkey: getPublicKey(deviceSk),
        roomId,
        expiresAt: NOW + 3600,
        now: () => NOW,
        seal: seal.pubkey,
        pqSeal: pq.commitment,
      })
      pqDevices.push({ deviceSk, sealSk: seal.secretKey, pqSeed: pq.seed, cred, ekBase64: pq.ekBase64 })
    }
    const legacySk = generateSecretKey()

    const recipients = [
      ...pqDevices.map((d) => ({
        device: getPublicKey(d.deviceSk),
        credential: d.cred,
        pqSeal: d.ekBase64,
      })),
      { device: getPublicKey(legacySk) },
    ]
    const nextEpoch = { epoch: 1, secret: randomBytes(32) }
    const events = encodeRekeyEvents({
      roomId,
      authoritySk: authSk,
      current: { epoch: 0, id: roomId, key: roomKey },
      next: nextEpoch,
      recipients,
      removed: [],
      commit: true,
      now: NOW + 5,
    })
    expect(events.length).toBeGreaterThan(1)
    expect(events[0]!.kind).toBe(KINDS.ROOM_REKEY)
    expect(events.slice(1).every((e) => e.kind === KINDS.ROOM_REKEY_SHARD)).toBe(true)
    for (const ev of events) relay.publish(ev)

    // Last PQ device joins and settles epoch 1 from the 1466 shard alone (without a desk running)
    const lastPq = pqDevices[41]!
    const latePqSession = new RoomSession({
      transport: new SimTransport(relay),
      secret,
      deviceSk: lastPq.deviceSk,
      identity: participant,
      authority,
      resume: lastPq.cred,
      sealKeys: [lastPq.sealSk],
      pqSealKeys: [{ pqSeed: lastPq.pqSeed, sealSk: lastPq.sealSk }],
      now: () => NOW + 10,
      timing: TIMING,
    })
    await latePqSession.join([], {})
    expect(latePqSession.epoch).toBe(1)

    // Legacy device in the same mixed room also opens epoch 1 classically
    const legacySession = new RoomSession({
      transport: new SimTransport(relay),
      secret,
      deviceSk: legacySk,
      identity: participant,
      authority,
      now: () => NOW + 10,
      timing: TIMING,
    })
    await legacySession.join([], {})
    expect(legacySession.epoch).toBe(1)

    await latePqSession.leave()
    await legacySession.leave()

    // Mixed room status in a session reports partial PQ coverage cleanly
    const liveRelay = new SimRelay({ replay: true })
    const pqPeer = new RoomSession({
      transport: new SimTransport(liveRelay),
      secret,
      deviceSk: generateSecretKey(),
      identity: authId,
      authority,
      now: () => NOW + 10,
      timing: TIMING,
    })
    const legacyRoster = encodeRosterEvent(
      {
        participant: participant.pubkey,
        device: getPublicKey(legacySk),
        credential: await createDeviceCredential({
          identity: participant,
          devicePubkey: getPublicKey(legacySk),
          roomId,
          expiresAt: NOW + 3600,
          now: () => NOW,
        }),
        tracks: [],
        claims: {},
        updatedAt: NOW + 10,
      },
      { roomId, roomKey, deviceSk: legacySk },
    )
    await pqPeer.join([], {})
    liveRelay.publish(legacyRoster)
    await settle()
    expect(pqPeer.pqProtection()).toMatchObject({ active: true, pqDevices: 1, totalDevices: 2 })
    await pqPeer.leave()
  })

  it('supports pqdm1. DM invites (including external signer PeerCrypt) and pairing pqSeal tags', async () => {
    const adaSk = generateSecretKey()
    const rowanSk = generateSecretKey()
    const wrongSk = generateSecretKey()
    const ada = getPublicKey(adaSk)
    const rowan = getPublicKey(rowanSk)
    const rowanPq = generatePqSealKey()
    const roguePq = generatePqSealKey()
    const link = encodeRoomLink('https://kithmoot.invalid', { secret: generateRoomSecret(), relays: ['wss://relay.example.com'], iceUrls: [] })

    const baseCrypt = localPeerCrypt(adaSk)
    const externalCryptAda: PeerCrypt = {
      encrypt: (p, m) => baseCrypt.encrypt(p, m),
      decrypt: (p, m) => baseCrypt.decrypt(p, m),
    }
    const rowanBaseCrypt = localPeerCrypt(rowanSk)
    let innerDecryptCalls = 0
    const rowanCrypt: PeerCrypt = {
      encrypt: (p, m) => rowanBaseCrypt.encrypt(p, m),
      decrypt: (p, m) => {
        innerDecryptCalls++
        if (m.startsWith(PQ_DM_PREFIX)) throw new Error('pqdm1 must never be passed to PeerCrypt.decrypt')
        return rowanBaseCrypt.decrypt(p, m)
      },
    }

    const invite = await sealInvite(link, {
      to: rowan,
      room: 'cd'.repeat(32),
      crypt: externalCryptAda,
      toPqEk: rowanPq.ek,
    })
    expect(invite.link.startsWith(PQ_DM_PREFIX)).toBe(true)

    // Missing or wrong PQ seed fails closed without calling inner PeerCrypt.decrypt
    expect(await openInvite(invite, { self: rowan, sender: ada, crypt: rowanCrypt })).toBeNull()
    expect(await openInvite(invite, { self: rowan, sender: ada, crypt: rowanCrypt, pqSeeds: [roguePq.seed] })).toBeNull()
    expect(innerDecryptCalls).toBe(0)

    // Mutated outer ciphertext fails closed
    const parts = invite.link.split('.')
    const tampered = { ...invite, link: `${PQ_DM_PREFIX}${parts[1]!.slice(0, -1)}${parts[1]!.endsWith('A') ? 'B' : 'A'}.${parts[2]}` }
    expect(await openInvite(tampered, { self: rowan, sender: ada, crypt: rowanCrypt, pqSeeds: [rowanPq.seed] })).toBeNull()

    // Valid PQ seed + PeerCrypt opens cleanly
    expect(await openInvite(invite, { self: rowan, sender: ada, crypt: rowanCrypt, pqSeeds: [rowanPq.seed] })).toBe(link)
    expect(innerDecryptCalls).toBe(1)

    // Wrong classical key fails closed too
    expect(await openInvite(invite, { self: rowan, sender: ada, crypt: localPeerCrypt(wrongSk), pqSeeds: [rowanPq.seed] })).toBeNull()

    // Pairing with { seal, pqSeal }
    const relay = new SimRelay()
    const { roomId, roomKey } = deriveRoom(randomBytes(32))
    const primarySk = generateSecretKey()
    const primaryId = localIdentity(primarySk)
    const secondarySk = generateSecretKey()
    const secSeal = generateSealKey()
    const secPq = generatePqSealKey()
    const code = createPairingCode()
    const host = hostPairing({
      transport: new SimTransport(relay),
      roomId,
      roomKey,
      code,
      identity: primaryId,
      deviceSk: generateSecretKey(),
      now: () => NOW,
    })
    const pairedCred = await requestPairing({
      transport: new SimTransport(relay),
      roomId,
      roomKey,
      code,
      deviceSk: secondarySk,
      seal: secSeal.pubkey,
      pqSeal: secPq.commitment,
      now: () => NOW,
      timeoutMs: 1000,
      retryMs: 100,
    })
    host.close()
    expect(pairedCred.tags.find((t) => t[0] === 'seal')?.[1]).toBe(secSeal.pubkey)
    expect(credentialPqSeal(pairedCred)).toBe(secPq.commitment)
    expect(verifiedPqSealEk(secPq.ek, pairedCred)).toEqual(secPq.ek)
  })
})
