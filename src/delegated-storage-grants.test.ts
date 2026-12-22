import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { bytesToHex } from '@noble/hashes/utils'
import { sha256 } from '@noble/hashes/sha2'
import { buildGrant, parseGroupEvent } from './group-grants.js'
import {
  delegationPayload,
  describeDelegatedKeeperStatus,
  deviceProofPayload,
  revocationPayload,
  signStorageDelegation,
  signStorageDelegationRevocation,
  signStorageDeviceProof,
  verifyGrantWithinDelegation,
  verifyStorageDelegation,
  verifyStorageDelegationRevocation,
  verifyStorageDeviceProof,
} from './delegated-storage-grants.js'

const NOW = 1_800_000_000

describe('delegated room storage grants', () => {
  it('verifies the shared cross-client wire vectors byte for byte', () => {
    const vector = JSON.parse(readFileSync(new URL('../vectors/delegated-storage-grants-v1.json', import.meta.url), 'utf8'))
    expect(bytesToHex(sha256(new TextEncoder().encode(delegationPayload(vector.delegation))))).toBe(vector.delegationDigest)
    expect(verifyStorageDelegation(vector.delegation, {
      roomId: vector.roomId,
      authority: vector.authority,
      server: vector.server,
      now: vector.now,
    })).toBe(true)

    expect(bytesToHex(sha256(new TextEncoder().encode(deviceProofPayload(vector.deviceProof))))).toBe(vector.deviceProofDigest)
    expect(verifyStorageDeviceProof(vector.deviceProof, {
      delegation: vector.delegation,
      now: vector.now,
    })).toBe(true)

    expect(bytesToHex(sha256(new TextEncoder().encode(revocationPayload(vector.revocation))))).toBe(vector.revocationDigest)
    expect(verifyStorageDelegationRevocation(vector.revocation, {
      roomId: vector.roomId,
      authority: vector.authority,
      server: vector.server,
    })).toBe(true)
  })

  it('rejects authority reuse, scope escalation, byte overflow, wrong rooms and invitation extensions', () => {
    const authoritySk = generateSecretKey()
    const authority = getPublicKey(authoritySk)
    const keeperSk = generateSecretKey()
    const keeper = getPublicKey(keeperSk)
    const owner = getPublicKey(generateSecretKey())
    const contactSk = generateSecretKey()
    const contact = getPublicKey(contactSk)
    const bystanderSk = generateSecretKey()
    const device = getPublicKey(generateSecretKey())
    const roomId = 'aa'.repeat(32)
    const otherRoom = 'bb'.repeat(32)

    // Keeper cannot be the room authority key.
    expect(() => signStorageDelegation({
      authoritySk,
      delegation: {
        delegationId: '11'.repeat(16),
        roomId,
        server: 'storage.example',
        keeper: authority,
        owner,
        contact,
        scopes: ['upload', 'get', 'delete'],
        maxDeviceBytes: '104857600',
        maxRoomBytes: '536870912',
        maxGrantSeconds: 86400,
        issuedAt: NOW,
        expiresAt: NOW + 7 * 86400,
      },
    })).toThrow()

    const delegation = signStorageDelegation({
      authoritySk,
      delegation: {
        delegationId: '11'.repeat(16),
        roomId,
        server: 'storage.example',
        keeper,
        owner,
        contact,
        scopes: ['upload', 'get'],
        maxDeviceBytes: '104857600',
        maxRoomBytes: '536870912',
        maxGrantSeconds: 86400,
        issuedAt: NOW,
        expiresAt: NOW + 7 * 86400,
      },
    })

    expect(verifyStorageDelegation(delegation, { roomId, authority, server: 'storage.example', now: NOW })).toBe(true)
    expect(verifyStorageDelegation(delegation, { roomId: otherRoom, authority, server: 'storage.example', now: NOW })).toBe(false)
    expect(verifyStorageDelegation(delegation, { roomId, authority, server: 'storage.example', now: NOW + 7 * 86400 })).toBe(false)

    // Bystander cannot forge a device proof for the delegated contact.
    const bystanderProof = signStorageDeviceProof({
      contactSk: bystanderSk,
      proof: {
        delegationId: delegation.delegationId,
        roomId,
        server: 'storage.example',
        contact: getPublicKey(bystanderSk),
        device,
        issuedAt: NOW,
        expiresAt: NOW + 3600,
      },
    })
    expect(verifyStorageDeviceProof(bystanderProof, { delegation, now: NOW })).toBe(false)

    const validGrant = parseGroupEvent(buildGrant({
      authoritySk: keeperSk,
      roomId,
      device,
      server: 'storage.example',
      scopes: ['upload', 'get'],
      bytes: '104857600',
      grantId: '22'.repeat(16),
      createdAt: NOW,
      expiration: NOW + 86400,
      status: 'active',
    }))
    expect(validGrant.ok && validGrant.parsed.type === 'grant').toBe(true)
    if (validGrant.ok && validGrant.parsed.type === 'grant') {
      expect(verifyGrantWithinDelegation(validGrant.parsed, delegation)).toEqual({ ok: true })
    }

    // Scope escalation (`delete` or `purge` outside delegation) refused by clients.
    const escalated = parseGroupEvent(buildGrant({
      authoritySk: keeperSk,
      roomId,
      device,
      server: 'storage.example',
      scopes: ['upload', 'get', 'delete'],
      bytes: '104857600',
      grantId: '23'.repeat(16),
      createdAt: NOW,
      expiration: NOW + 86400,
      status: 'active',
    }))
    if (escalated.ok && escalated.parsed.type === 'grant') {
      expect(verifyGrantWithinDelegation(escalated.parsed, delegation)).toEqual({ ok: false, reason: 'scope-escalation' })
    }

    // Attempting to extend past the Kith invitation expiry is refused by clients.
    const extended = parseGroupEvent(buildGrant({
      authoritySk: keeperSk,
      roomId,
      device,
      server: 'storage.example',
      scopes: ['upload', 'get'],
      bytes: '104857600',
      grantId: '24'.repeat(16),
      createdAt: NOW + 7 * 86400 - 3600,
      expiration: NOW + 7 * 86400 + 3600,
      status: 'active',
    }))
    if (extended.ok && extended.parsed.type === 'grant') {
      expect(verifyGrantWithinDelegation(extended.parsed, delegation)).toEqual({ ok: false, reason: 'exceeds-delegation-expiry' })
    }

    // Per-device byte cap overflow refused.
    const oversized = parseGroupEvent(buildGrant({
      authoritySk: keeperSk,
      roomId,
      device,
      server: 'storage.example',
      scopes: ['upload', 'get'],
      bytes: '104857601',
      grantId: '25'.repeat(16),
      createdAt: NOW,
      expiration: NOW + 86400,
      status: 'active',
    }))
    if (oversized.ok && oversized.parsed.type === 'grant') {
      expect(verifyGrantWithinDelegation(oversized.parsed, delegation)).toEqual({ ok: false, reason: 'bytes-exceeded' })
    }

    // Device revocation blocks that device while leaving room link untouched.
    const deviceRev = signStorageDelegationRevocation({
      authoritySk,
      revocation: {
        roomId,
        server: 'storage.example',
        delegationId: delegation.delegationId,
        keeper,
        device,
        reason: 'device-removed',
        revokedAt: NOW + 10,
      },
    })
    if (validGrant.ok && validGrant.parsed.type === 'grant') {
      expect(verifyGrantWithinDelegation(validGrant.parsed, delegation, [deviceRev])).toEqual({ ok: false, reason: 'device-revoked' })
    }
  })

  it('never falls back to a public file server when the keeper is offline', () => {
    const existing = describeDelegatedKeeperStatus({
      keeperReachable: false,
      hasValidExistingGrant: true,
      delegationActive: true,
      revoked: false,
      ownerName: 'Ada',
    })
    expect(existing.state).toBe('using-existing-grant')
    expect(existing.allowPublicFallback).toBe(false)
    expect(existing.message).toContain('without changing the room link')

    const waiting = describeDelegatedKeeperStatus({
      keeperReachable: false,
      hasValidExistingGrant: false,
      delegationActive: true,
      revoked: false,
      ownerName: 'Ada',
    })
    expect(waiting.state).toBe('waiting-for-keeper')
    expect(waiting.allowPublicFallback).toBe(false)
    expect(waiting.message).toContain('will not fall back to a public server')
  })
})
