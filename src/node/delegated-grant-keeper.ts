/**
 * Optional standalone delegated storage grant keeper (G26, G27, G31).
 *
 * Runs separately alongside a Wildbloom storage node (or anywhere with
 * outbound HTTPS to that node — no inbound port required). Holds ONLY its own
 * dedicated keeper key and persisted ledger; never holds the room authority
 * key, owner personal signing key, room messages or file decryption keys.
 */

import { bytesToHex, randomBytes } from '@noble/hashes/utils'
import { schnorr } from '@noble/curves/secp256k1.js'
import {
  buildGrant,
  buildReset,
  groupNodeFromBase,
  parseGroupEvent,
  type GroupEvent,
} from '../group-grants.js'
import {
  verifyStorageDelegation,
  verifyStorageDelegationRevocation,
  verifyStorageDeviceProof,
  type DelegatableStorageScope,
  type DelegationRevocationReason,
  type StorageDelegation,
  type StorageDelegationRevocation,
  type StorageDeviceProof,
} from '../delegated-storage-grants.js'

export type KithVerificationStatus = 'allow' | 'wait' | 'deny'

export interface DelegatedKeeperStore {
  load(): Promise<string | undefined>
  save(json: string): Promise<void>
}

interface ActiveDeviceRecord {
  grantId: string
  delegationId: string
  roomId: string
  server: string
  contact: string
  device: string
  bytes: string
  scopes: DelegatableStorageScope[]
  expiration: number
  event: GroupEvent
}

interface PersistedLedger {
  version: 1
  delegations: Record<string, { authority: string; delegation: StorageDelegation }>
  revokedDelegations: Record<string, StorageDelegationRevocation>
  revokedDevices: Record<string, { roomId: string; server: string; device: string; revokedAt: number; reason: DelegationRevocationReason }>
  revokedKeepers: Record<string, StorageDelegationRevocation>
  grants: Record<string, ActiveDeviceRecord>
  revokedGrantIds: Record<string, GroupEvent>
  pendingNodePosts: GroupEvent[]
}

export interface DelegatedKeeperOptions {
  /** Dedicated signing key for THIS grant keeper only (enrolled on Wildbloom). */
  keeperSk: Uint8Array
  /** Map from canonical server hostname -> HTTPS/HTTP node base URL (e.g. `https://storage.example`). */
  nodeOrigins: Readonly<Record<string, string>>
  /** Fresh mutual Signet/Vennel Kith verification check for `(owner, contact)`. */
  verifyKith: (owner: string, contact: string, nowSeconds: number) => Promise<KithVerificationStatus> | KithVerificationStatus
  store: DelegatedKeeperStore
  fetch?: typeof fetch
  now?: () => number
  randomHex16?: () => string
}

export type EnrolResult =
  | { ok: true; grant: GroupEvent; postedToNode: boolean }
  | {
    ok: false
    code:
      | 'unknown-delegation'
      | 'delegation-revoked'
      | 'keeper-revoked'
      | 'device-revoked'
      | 'delegation-expired'
      | 'kith-denied'
      | 'kith-stale'
      | 'invalid-device-proof'
      | 'scope-escalation'
      | 'device-bytes-exceeded'
      | 'room-bytes-exceeded'
      | 'extension-refused'
      | 'unknown-server'
    message: string
  }

function emptyLedger(): PersistedLedger {
  return {
    version: 1,
    delegations: {},
    revokedDelegations: {},
    revokedDevices: {},
    revokedKeepers: {},
    grants: {},
    revokedGrantIds: {},
    pendingNodePosts: [],
  }
}

function deviceKey(roomId: string, server: string, device: string): string {
  return `${roomId}:${server}:${device}`
}

function keeperKey(roomId: string, server: string): string {
  return `${roomId}:${server}`
}

export class DelegatedStorageKeeper {
  readonly pubkey: string
  readonly #sk: Uint8Array
  readonly #origins = new Map<string, string>()
  readonly #verifyKith: DelegatedKeeperOptions['verifyKith']
  readonly #store: DelegatedKeeperStore
  readonly #fetch: typeof fetch
  readonly #now: () => number
  readonly #randomHex16: () => string
  #ledger: PersistedLedger
  #lock: Promise<void> = Promise.resolve()

  private constructor(opts: DelegatedKeeperOptions, ledger: PersistedLedger) {
    this.#sk = opts.keeperSk.slice()
    this.pubkey = bytesToHex(schnorr.getPublicKey(this.#sk))
    for (const [host, base] of Object.entries(opts.nodeOrigins)) {
      const parsed = groupNodeFromBase(base)
      if (parsed.server !== host.toLowerCase()) {
        throw new Error(`Node origin ${base} does not match hostname ${host}`)
      }
      this.#origins.set(parsed.server, parsed.base)
    }
    this.#verifyKith = opts.verifyKith
    this.#store = opts.store
    this.#fetch = opts.fetch ?? fetch
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000))
    this.#randomHex16 = opts.randomHex16 ?? (() => bytesToHex(randomBytes(16)))
    this.#ledger = ledger
  }

  static async open(opts: DelegatedKeeperOptions): Promise<DelegatedStorageKeeper> {
    const raw = await opts.store.load()
    const ledger = raw ? (JSON.parse(raw) as PersistedLedger) : emptyLedger()
    if (ledger.version !== 1) throw new Error('Unsupported delegated grant keeper ledger version.')
    return new DelegatedStorageKeeper(opts, ledger)
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#lock.then(work, work)
    this.#lock = run.then(() => {}, () => {})
    return run
  }

  async #save(): Promise<void> {
    await this.#store.save(JSON.stringify(this.#ledger, null, 2))
  }

  /** Register an owner-signed delegation after verifying the room authority signature
   *  and confirming it names THIS keeper pubkey and a configured storage server. */
  registerDelegation(authority: string, delegation: unknown): Promise<void> {
    return this.#serial(async () => {
      const now = this.#now()
      const roomId = (delegation as { roomId?: string })?.roomId ?? ''
      if (!verifyStorageDelegation(delegation, { roomId, authority, now })) {
        throw new Error('Invalid or expired owner storage delegation.')
      }
      if (delegation.keeper !== this.pubkey) {
        throw new Error('Delegation does not name this keeper.')
      }
      if (!this.#origins.has(delegation.server)) {
        throw new Error(`Keeper is not configured for storage server ${delegation.server}.`)
      }
      if (this.#ledger.revokedKeepers[keeperKey(delegation.roomId, delegation.server)]) {
        throw new Error('This keeper has been revoked for that room and server.')
      }
      if (this.#ledger.revokedDelegations[delegation.delegationId]) {
        throw new Error('This delegation has already been revoked.')
      }
      this.#ledger.delegations[delegation.delegationId] = { authority: authority.toLowerCase(), delegation }
      await this.#save()
    })
  }

  /** Enrol a verified device or renew an existing short grant while the owner is offline. */
  enrolOrRenew(request: {
    delegationId: string
    proof: StorageDeviceProof
    requestedScopes?: readonly DelegatableStorageScope[]
    requestedBytes?: string | bigint
    requestedSeconds?: number
  }): Promise<EnrolResult> {
    return this.#serial(async () => {
      const now = this.#now()
      const record = this.#ledger.delegations[request.delegationId]
      if (!record) {
        return { ok: false, code: 'unknown-delegation', message: 'Unknown storage delegation.' }
      }
      const { delegation } = record
      if (this.#ledger.revokedKeepers[keeperKey(delegation.roomId, delegation.server)]) {
        return { ok: false, code: 'keeper-revoked', message: 'This grant keeper has been revoked.' }
      }
      if (this.#ledger.revokedDelegations[delegation.delegationId]) {
        return { ok: false, code: 'delegation-revoked', message: 'This storage delegation was revoked.' }
      }
      if (delegation.expiresAt <= now) {
        return { ok: false, code: 'delegation-expired', message: 'This Kith storage invitation has expired. Only the room owner can extend it.' }
      }
      if (!this.#origins.has(delegation.server)) {
        return { ok: false, code: 'unknown-server', message: 'Storage server is not configured on this keeper.' }
      }
      if (!verifyStorageDeviceProof(request.proof, { delegation, now })) {
        return { ok: false, code: 'invalid-device-proof', message: 'Device ownership proof is invalid or does not match the delegated contact and room.' }
      }
      const dKey = deviceKey(delegation.roomId, delegation.server, request.proof.device)
      if (this.#ledger.revokedDevices[dKey]) {
        return { ok: false, code: 'device-revoked', message: 'This device was revoked and cannot receive a new grant.' }
      }

      const kith = await this.#verifyKith(delegation.owner, delegation.contact, now)
      if (kith === 'deny') {
        // Confirmed block or downgrade: actively revoke any existing grants for this delegation.
        await this.#revokeDelegationGrantsLocked(delegation, 'contact-blocked', now)
        return { ok: false, code: 'kith-denied', message: 'Contact is blocked or no longer meets mutual Kith verification.' }
      }
      if (kith === 'wait') {
        return { ok: false, code: 'kith-stale', message: 'Signet Kith verification is stale; new grants are paused until refreshed.' }
      }

      const scopes = (request.requestedScopes ?? delegation.scopes) as DelegatableStorageScope[]
      if (!scopes.length || !scopes.every(s => delegation.scopes.includes(s))) {
        return { ok: false, code: 'scope-escalation', message: 'Requested scopes exceed the owner delegation.' }
      }

      const maxDevice = BigInt(delegation.maxDeviceBytes)
      const maxRoom = BigInt(delegation.maxRoomBytes)
      const bytes = request.requestedBytes !== undefined ? BigInt(request.requestedBytes) : maxDevice
      if (bytes <= 0n || bytes > maxDevice) {
        return { ok: false, code: 'device-bytes-exceeded', message: 'Requested device byte quota exceeds the owner delegation.' }
      }

      // Check aggregate room quota across all OTHER active devices under this delegation.
      let otherActiveBytes = 0n
      for (const existing of Object.values(this.#ledger.grants)) {
        if (existing.delegationId !== delegation.delegationId) continue
        if (existing.device === request.proof.device) continue
        if (existing.expiration <= now) continue
        otherActiveBytes += BigInt(existing.bytes)
      }
      if (otherActiveBytes + bytes > maxRoom) {
        return { ok: false, code: 'room-bytes-exceeded', message: 'Active devices would exceed the delegated room storage ceiling.' }
      }

      const desiredSeconds = request.requestedSeconds ?? delegation.maxGrantSeconds
      if (!Number.isSafeInteger(desiredSeconds) || desiredSeconds <= 0) {
        return { ok: false, code: 'extension-refused', message: 'Invalid grant duration.' }
      }
      if (desiredSeconds > delegation.maxGrantSeconds) {
        return { ok: false, code: 'extension-refused', message: 'Requested grant lifetime exceeds the delegated renewal window.' }
      }
      // Hard ceiling: a keeper can NEVER mint a grant past the owner's invitation expiry.
      const cappedExpiration = Math.min(now + desiredSeconds, delegation.expiresAt)
      if (cappedExpiration <= now) {
        return { ok: false, code: 'delegation-expired', message: 'Delegation has expired.' }
      }

      const previous = this.#ledger.grants[dKey]
      const grantId = previous && !this.#ledger.revokedGrantIds[previous.grantId] ? previous.grantId : this.#randomHex16()
      const event = buildGrant({
        authoritySk: this.#sk,
        roomId: delegation.roomId,
        device: request.proof.device,
        server: delegation.server,
        scopes,
        ...(scopes.includes('upload') ? { bytes } : {}),
        grantId,
        createdAt: now,
        expiration: cappedExpiration,
        status: 'active',
      })

      this.#ledger.grants[dKey] = {
        grantId,
        delegationId: delegation.delegationId,
        roomId: delegation.roomId,
        server: delegation.server,
        contact: delegation.contact,
        device: request.proof.device,
        bytes: bytes.toString(),
        scopes: [...scopes],
        expiration: cappedExpiration,
        event,
      }
      await this.#save()

      const postedToNode = await this.#postToNode(delegation.server, event)
      return { ok: true, grant: event, postedToNode }
    })
  }

  /** Apply an owner-signed revocation (contact blocked, single device removed, or keeper revoked/replaced). */
  applyRevocation(authority: string, revocation: unknown): Promise<{ revokedGrants: GroupEvent[]; pendingPosts: number }> {
    return this.#serial(async () => {
      const now = this.#now()
      const roomId = (revocation as { roomId?: string })?.roomId ?? ''
      if (!verifyStorageDelegationRevocation(revocation, { roomId, authority })) {
        throw new Error('Invalid owner revocation signature.')
      }
      if (revocation.keeper !== this.pubkey) {
        throw new Error('Revocation does not name this keeper.')
      }

      const revokedGrants: GroupEvent[] = []
      if (revocation.device) {
        const dKey = deviceKey(revocation.roomId, revocation.server, revocation.device)
        this.#ledger.revokedDevices[dKey] = {
          roomId: revocation.roomId,
          server: revocation.server,
          device: revocation.device,
          revokedAt: revocation.revokedAt,
          reason: revocation.reason,
        }
        const active = this.#ledger.grants[dKey]
        if (active) {
          revokedGrants.push(await this.#revokeGrantRecordLocked(active, now))
        }
      } else if (revocation.delegationId) {
        this.#ledger.revokedDelegations[revocation.delegationId] = revocation
        const matching = Object.values(this.#ledger.grants).filter(g => g.delegationId === revocation.delegationId)
        for (const active of matching) {
          revokedGrants.push(await this.#revokeGrantRecordLocked(active, now))
        }
      } else {
        // Whole keeper revoked or replaced for this room+server: emit a signed reset as well as grant revocations.
        this.#ledger.revokedKeepers[keeperKey(revocation.roomId, revocation.server)] = revocation
        for (const [id, rec] of Object.entries(this.#ledger.delegations)) {
          if (rec.delegation.roomId === revocation.roomId && rec.delegation.server === revocation.server) {
            this.#ledger.revokedDelegations[id] = revocation
          }
        }
        const matching = Object.values(this.#ledger.grants).filter(
          g => g.roomId === revocation.roomId && g.server === revocation.server,
        )
        for (const active of matching) {
          revokedGrants.push(await this.#revokeGrantRecordLocked(active, now))
        }
        const reset = buildReset({
          authoritySk: this.#sk,
          roomId: revocation.roomId,
          server: revocation.server,
          createdAt: now,
          expiration: now + 3600,
        })
        revokedGrants.push(reset)
        await this.#enqueueAndPostLocked(revocation.server, reset)
      }

      await this.#save()
      return { revokedGrants, pendingPosts: this.#ledger.pendingNodePosts.length }
    })
  }

  /** Reject any attempt to replay a revoked grant after a restart. */
  acceptsGrantReplay(event: unknown): boolean {
    const verdict = parseGroupEvent(event, { keepers: [this.pubkey], now: this.#now() })
    if (!verdict.ok || verdict.parsed.type !== 'grant') return false
    const g = verdict.parsed
    if (this.#ledger.revokedGrantIds[g.grantId]) return false
    if (this.#ledger.revokedDevices[deviceKey(g.roomId, g.server, g.device)]) return false
    if (this.#ledger.revokedKeepers[keeperKey(g.roomId, g.server)]) return false
    return true
  }

  /** Retry any revocations or resets that could not reach the node during an outage. */
  flushPendingRevocations(): Promise<{ delivered: number; remaining: number }> {
    return this.#serial(async () => {
      const remaining: GroupEvent[] = []
      let delivered = 0
      for (const event of this.#ledger.pendingNodePosts) {
        const parsed = parseGroupEvent(event)
        const server = parsed.ok ? parsed.parsed.server : undefined
        if (server && await this.#postToNode(server, event)) delivered++
        else remaining.push(event)
      }
      this.#ledger.pendingNodePosts = remaining
      await this.#save()
      return { delivered, remaining: remaining.length }
    })
  }

  async #revokeDelegationGrantsLocked(delegation: StorageDelegation, reason: DelegationRevocationReason, now: number): Promise<void> {
    this.#ledger.revokedDelegations[delegation.delegationId] = {
      op: 'storage-delegation-revoke',
      roomId: delegation.roomId,
      server: delegation.server,
      delegationId: delegation.delegationId,
      keeper: this.pubkey,
      reason,
      revokedAt: now,
      sig: '0'.repeat(128),
    }
    const matching = Object.values(this.#ledger.grants).filter(g => g.delegationId === delegation.delegationId)
    for (const active of matching) {
      await this.#revokeGrantRecordLocked(active, now)
    }
    await this.#save()
  }

  async #revokeGrantRecordLocked(active: ActiveDeviceRecord, now: number): Promise<GroupEvent> {
    const createdAt = Math.max(now, active.event.created_at + 1)
    const expiration = Math.max(createdAt + 60, active.expiration)
    const revoked = buildGrant({
      authoritySk: this.#sk,
      roomId: active.roomId,
      device: active.device,
      server: active.server,
      scopes: active.scopes,
      ...(active.scopes.includes('upload') ? { bytes: active.bytes } : {}),
      grantId: active.grantId,
      createdAt,
      expiration,
      status: 'revoked',
    })
    delete this.#ledger.grants[deviceKey(active.roomId, active.server, active.device)]
    this.#ledger.revokedGrantIds[active.grantId] = revoked
    await this.#enqueueAndPostLocked(active.server, revoked)
    return revoked
  }

  async #enqueueAndPostLocked(server: string, event: GroupEvent): Promise<void> {
    const ok = await this.#postToNode(server, event)
    if (!ok) this.#ledger.pendingNodePosts.push(event)
  }

  async #postToNode(server: string, event: GroupEvent): Promise<boolean> {
    const base = this.#origins.get(server)
    if (!base) return false
    try {
      const response = await this.#fetch(`${base}/groups/v1/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(event),
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
      })
      return response.ok || response.status === 409
    } catch {
      return false
    }
  }
}
