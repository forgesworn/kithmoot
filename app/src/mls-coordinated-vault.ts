import { ADMIN_INVITATION_SIGN_METHOD, adminInvitationDigest, readAdminInvitationSignBody, type AdminInvitationContext } from '../../src/vmls/admin-invitation.js'
/** Typed browser vault under the persona's restore witness (P3-03c).
 * Production remains disabled. Secret records are opened only inside a
 * coordinator transaction; prompts and identity signing happen outside it.
 * Only promoted results acquire reply provenance and can leave this vault. */
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { base32 } from '@scure/base'
import { finalizeEvent, type Event } from 'nostr-tools/pure'
import { verifyCredentialTombstone } from '../../src/vmls/credential-tombstone.js'
import type { PersonCredential } from '../../src/vmls/binding.js'
import { createDeviceCredential } from '../../src/credential.js'
import type { ParticipantIdentity } from '../../src/identity.js'
import { readMlsRoom } from './mls-room-store.js'
import { INVITATION_SIGN_METHOD, invitationDigest, readInvitationSignBody, type InvitationContext } from '../../src/vmls/invitation.js'
import { bindingDigest, checkUnsignedBinding, readUnsignedBinding, verifyPersonCredential } from '../../src/vmls/binding.js'
import { BrowserPersonaCoordinator, InvalidPersonaRecord, type PersonaReader, type PersonaTransaction, type CoordinationResult } from './mls-persona-coordinator.js'
import { PersonaStorageError } from './mls-persona-store.js'
import {
  type MlsVault, SIGN_METHOD, MAX_JOURNAL_RECORDS, MAX_OPERATION_SECONDS,
  base64Decode, base64Encode, signRequestShape, scopeShape, sameScope, refusalOf,
  type ConsentScope, type ConsentPrompt, type ConsentDecision, type DeviceRecord,
  type EnrolledDevice, type JournalEntry, type PolicyRecord, type VaultContext,
  type VaultRefusal, type VaultResult, type SignLeafBindingRequest, type SignLeafBindingReply,
} from './mls-vault.js'

import {
  admissionProofInput, admissionProofPlan, admissionProofWire, admissionProofEvent,
  admissionProofKey, admissionProofReply, matchingAdmissionProof, admissionProofTemplates,
  readAdmissionProofJournal, saveAdmissionProofJournal, MAX_ADMISSION_PROOF_RECORDS,
  type AdmissionProofInput, type AdmissionProofPrompt, type AdmissionProofReply,
  type AdmissionProofEntry, type AdmissionProofPlan,
} from './mls-admission-proof.js'

import {
  keeperInboxAuthRequest, keeperInboxAuthKey, keeperInboxDestination, keeperInboxPermissionLive,
  keeperInboxPermissionExpiration, keeperInboxPermissionDevice, keeperInboxPermissionGrant,
  type KeeperInboxAuthRequest, type KeeperInboxAuthReply, type KeeperInboxAuthPrompt,
} from './mls-keeper-inbox-auth.js'

export const BOX_METHOD = 'signBoxRequestV1/1'
const RECORD = bytesToHex(new TextEncoder().encode('kithmoot.typed-vault.v1'))
const HEX = /^[0-9a-f]{64}(?![\s\S])/
const EMPTY = bytesToHex(sha256(new Uint8Array()))
const refuse = (refusal: VaultRefusal): { ok: false; refusal: VaultRefusal } => ({ ok: false, refusal })
const ok = <T>(value: T): VaultResult<T> => ({ ok: true, value })
const typedScope = (s: ConsentScope) => scopeShape(s) && HEX.test(s.persona) && HEX.test(s.device) && HEX.test(s.homeBox)
const leafKey = (r: SignLeafBindingRequest) => JSON.stringify([r.v, r.operation, r.body, r.digest, r.expires_at])
const boxKey = (r: BoxRequest) => JSON.stringify([r.v, r.box, r.method, r.path, r.payload])

export interface InvitationSignRequest {
  v: 1; method: typeof INVITATION_SIGN_METHOD; session: string; operation: string
  body: string; digest: string; expires_at: number
}
export interface InvitationSignReply extends SignLeafBindingReply { readonly method: typeof INVITATION_SIGN_METHOD }
export interface InvitationConsent { method: typeof INVITATION_SIGN_METHOD; principal: string; persona: string; device: string; homeBox: string; context: InvitationContext; purpose?: 'accept' }
export type InvitationConsentPrompt = (scope: InvitationConsent) => Promise<ConsentDecision>
interface InvitationJournal { request: string; operation: string; generation: number; revision: string; validBefore: number; deadline: number; state: 'pending' | 'denied' | 'signed'; signature?: string }
const invitationKey = (r: InvitationSignRequest) => JSON.stringify([r.v, r.method, r.session, r.operation, r.body, r.digest, r.expires_at])
function invitationShape(input: unknown): InvitationSignRequest | undefined {
  if (!input || typeof input !== 'object' || Object.keys(input).sort().join(',') !== 'body,digest,expires_at,method,operation,session,v') return
  const r = input as InvitationSignRequest
  return r.v === 1 && r.method === INVITATION_SIGN_METHOD && [r.session, r.operation, r.digest].every(v => typeof v === 'string' && HEX.test(v)) &&
    typeof r.body === 'string' && r.body.length <= 16384 && Number.isSafeInteger(r.expires_at) && r.expires_at >= 0 ? { ...r } : undefined
}
export interface AdminInvitationSignRequest {
  v: 1; method: typeof ADMIN_INVITATION_SIGN_METHOD; session: string; operation: string
  body: string; digest: string; expires_at: number
}
export interface AdminInvitationSignReply extends SignLeafBindingReply { readonly method: typeof ADMIN_INVITATION_SIGN_METHOD }
export interface AdminInvitationConsent { method: typeof ADMIN_INVITATION_SIGN_METHOD; principal: string; persona: string; device: string; homeBox: string; context: AdminInvitationContext; purpose?: 'accept' }
export type AdminInvitationConsentPrompt = (scope: AdminInvitationConsent) => Promise<ConsentDecision>
const adminInvitationKey = (r: AdminInvitationSignRequest) => JSON.stringify([r.v, r.method, r.session, r.operation, r.body, r.digest, r.expires_at])
function adminInvitationShape(input: unknown): AdminInvitationSignRequest | undefined {
  if (!input || typeof input !== 'object' || Object.keys(input).sort().join(',') !== 'body,digest,expires_at,method,operation,session,v') return
  const r = input as AdminInvitationSignRequest
  return r.v === 1 && r.method === ADMIN_INVITATION_SIGN_METHOD && [r.session, r.operation, r.digest].every(v => typeof v === 'string' && HEX.test(v)) &&
    typeof r.body === 'string' && r.body.length <= 16384 && Number.isSafeInteger(r.expires_at) && r.expires_at >= 0 ? { ...r } : undefined
}
interface RecordV1 {
  version: 1
  persona: string
  installation: string
  device: DeviceRecord
  policy: PolicyRecord
  journal: JournalEntry[]
  invitationJournal?: InvitationJournal[]
  retired: string[]
  /** Retained permanently: a migration retry cannot overwrite newer work. */
  migrated: boolean
}
export interface VaultOverview { device: EnrolledDevice; approved: ConsentScope[]; revoked: boolean }
export interface BoxRequest { v: 1; box: string; method: string; path: string; payload: string }
export interface BoxReply { readonly v: 1; readonly device: string; readonly authorization: string }
export interface VaultSignals { revision(): string; invalidate(): void }
export class BrowserCoordinatedVaultSignals implements VaultSignals {
  constructor(private readonly storage: Storage = globalThis.localStorage, private readonly key = 'kithmoot.mls-coordinated-vault.revision') {}
  revision(): string { return this.storage.getItem(this.key) ?? '' }
  invalidate(): void { this.storage.setItem(this.key, crypto.randomUUID()) }
}
export interface CoordinatedVaultOptions {
  now?: () => number
  generation?: () => number
  signals?: VaultSignals
}

/** A single instance belongs to an app account lifetime. Constructing another
 * mints a boot nonce, so a pre-restart operation id is stale, even if the app's
 * numeric generation repeats. Signals synchronously invalidate other tabs. */
export class CoordinatedMlsVault {
  readonly #boot = crypto.randomUUID()
  readonly #now: () => number
  readonly #generation: () => number
  readonly #signals: VaultSignals
  #bumps = 0
  #made = new WeakMap<object, { ctx: VaultContext; request: string; validBefore: number; deadline: number }>()
  // In-memory only. Do not evict live entries: eviction could repeat an id.
  #boxTimes = new Map<string, number>()
  #boxClockFloor = 0
  #invitationMade = new WeakMap<object, { ctx: VaultContext; request: string; validBefore: number; deadline: number }>()
  #admissionPrompts = new Set<string>()
  #keeperPrompts = new Set<string>()
  #keeperClockFloor = 0
  #keeperMade = new WeakMap<object, { ctx: VaultContext; request: string; device: string; credential: string; validBefore: number; deadline: number; current: () => boolean }>()
  constructor(private readonly coordinator: BrowserPersonaCoordinator, options: CoordinatedVaultOptions = {}) {
    this.#now = options.now ?? (() => Math.floor(Date.now() / 1000))
    this.#generation = options.generation ?? (() => 0)
    this.#signals = options.signals ?? new BrowserCoordinatedVaultSignals()
  }
  context(principal: string, persona: string): VaultContext {
    return Object.freeze({ principal, persona, generation: this.#generation(), revision: this.#revision() })
  }
  #revision(): string { return `${this.#boot}:${this.#bumps}:${this.#signals.revision()}` }
  #current(ctx: VaultContext): boolean {
    return Number.isSafeInteger(ctx.generation) && ctx.generation >= 0 && ctx.generation === this.#generation() && ctx.revision === this.#revision()
  }
  bump(): void { this.#bumps++; this.coordinator.invalidate() }
  /** Clearing still retains the coordinator's retirement duty and exact-subject
   * recovery. Invalidate every tab before attempting the destructive operation. */
  async clear(ctx: VaultContext, installation: string) {
    if (!HEX.test(installation)) throw new Error('Reopen the installation before clearing it.')
    const writing = this.#invalidateContext(ctx)
    if (!writing) return { state: 'pending' as const, reason: 'stale' as const, refused: false }
    return this.coordinator.clear(ctx.persona, () => this.#current(writing), installation)
  }
  async #run<T>(ctx: VaultContext, work: (tx: PersonaTransaction) => Promise<VaultResult<T>>): Promise<VaultResult<T>> {
    return this.#coordinate(ctx, () => this.coordinator.transact(ctx.persona, work, () => this.#current(ctx)))
  }
  async #look<T>(ctx: VaultContext, work: (tx: PersonaReader) => Promise<VaultResult<T>>): Promise<VaultResult<T>> {
    return this.#coordinate(ctx, () => this.coordinator.readConfirmed(ctx.persona, work, () => this.#current(ctx)))
  }
  async #coordinate<T>(ctx: VaultContext, work: () => Promise<CoordinationResult<VaultResult<T>>>): Promise<VaultResult<T>> {
    if (!HEX.test(ctx.persona) || !ctx.principal) return refuse('unauthorised')
    if (!this.#current(ctx)) return refuse('stale')
    let result: CoordinationResult<VaultResult<T>>
    try {
      result = await work()
    } catch (error) {
      this.coordinator.invalidate(ctx.persona)
      if (error instanceof PersonaStorageError && ['seal-lost', 'missing-record', 'invalid'].includes(error.code)) return refuse('restore-fenced')
      throw error
    }
    if (!this.#current(ctx)) return refuse('stale')
    if (result.state === 'active') return result.value
    return refuse(result.state === 'fenced' ? 'restore-fenced' : result.reason === 'stale' ? 'stale' : 'witness-pending')
  }
  async #with<T>(tx: PersonaReader, persona: string, work: (r: RecordV1 | undefined) => Promise<T>): Promise<T> {
    const r = await readRecord(tx, persona)
    try { return await work(r) } finally { if (r) r.device.scalar = '' }
  }
  #device(r: RecordV1 | undefined, now = this.#now()): VaultRefusal | undefined {
    if (!r) return 'unauthorised'
    if (!Number.isSafeInteger(now) || now < 0 || r.device.credentialExpiresAt <= now) return 'expired'
    if (r.policy.revoked.includes(r.device.credentialId) || r.retired.includes(r.device.device)) return 'revoked'
    return undefined
  }
  #public(d: DeviceRecord): EnrolledDevice {
    return { persona: d.persona, device: d.device, credentialId: d.credentialId, credentialExpiresAt: d.credentialExpiresAt }
  }
  overview(ctx: VaultContext): Promise<VaultResult<VaultOverview | null>> {
    return this.#run(ctx, tx => this.#with(tx, ctx.persona, async r => ok(r ? {
      device: this.#public(r.device), approved: r.policy.approved.filter(s => s.principal === ctx.principal).map(s => ({ ...s })),
      revoked: r.policy.revoked.includes(r.device.credentialId),
    } : null)))
  }
  device(ctx: VaultContext): Promise<VaultResult<EnrolledDevice>> {
    return this.#run(ctx, tx => this.#with(tx, ctx.persona, async r => r ? ok(this.#public(r.device)) : refuse('unauthorised')))
  }

  /** Read one witnessed policy and device, so a room operation cannot use
   * a different revocation snapshot from its signing credential. */
  engineCredential(ctx: VaultContext): Promise<VaultResult<{
    device: EnrolledDevice; credential: DeviceRecord['credential']; revoked: Uint8Array[]
  }>> {
    return this.#run(ctx, tx => this.#with(tx, ctx.persona, async r => {
      const refusal = this.#device(r)
      return refusal || !r ? refuse(refusal ?? 'unauthorised') : ok({
        device: this.#public(r.device), credential: structuredClone(r.device.credential),
        revoked: r.policy.revoked.map(id => hexToBytes(id)),
      })
    }))
  }
  async credential(ctx: VaultContext): Promise<VaultResult<{ device: EnrolledDevice; credential: DeviceRecord['credential'] }>> {
    const result = await this.engineCredential(ctx)
    if (!result.ok) return result
    const { device, credential } = result.value
    return ok({ device, credential })
  }
  current(ctx: VaultContext): boolean { return this.#current(ctx) }
  usesCoordinator(coordinator: BrowserPersonaCoordinator): boolean { return this.coordinator === coordinator }

  /** Trusted room transaction helper: uses its existing persona lock, never
   * acquires another. Rechecks current durable device/credential and, for a
   * pending signature, its exact stored scoped permission before completion. */
  async checkRoomDevice(tx: PersonaReader, ctx: VaultContext, device: string, credentialId: string, homeBox?: string): Promise<VaultResult<void>> {
    if (!this.#current(ctx)) return refuse('stale')
    return this.#with(tx, ctx.persona, async r => {
      const reason = this.#device(r)
      if (reason || !r) return refuse(reason ?? 'unauthorised')
      if (r.device.device !== device || r.device.credentialId !== credentialId) return refuse('stale')
      if (homeBox && !r.policy.approved.some(s => sameScope(s, { principal: ctx.principal, persona: ctx.persona, device, homeBox, method: SIGN_METHOD }))) return refuse('unauthorised')
      return this.#current(ctx) ? ok(undefined) : refuse('stale')
    })
  }

  /** Trusted private-outbox reservation: inspect public current device metadata
   * under its existing persona transaction, without another lock or signer. */
  async keeperInboxDevice(tx: PersonaReader, ctx: VaultContext, device: string): Promise<VaultResult<EnrolledDevice>> {
    if (!this.#current(ctx)) return refuse('stale')
    return this.#with(tx, ctx.persona, async r => {
      const reason = this.#device(r)
      if (reason || !r) return refuse(reason ?? 'unauthorised')
      if (r.device.device !== device) return refuse('unauthorised')
      return this.#current(ctx) ? ok(this.#public(r.device)) : refuse('stale')
    })
  }

  async enrol(ctx: VaultContext, identity: ParticipantIdentity, expiresAt: number, options: { replace?: boolean; expectedDevice?: string } = {}): Promise<VaultResult<EnrolledDevice>> {
    const replace = options.replace === true
    if (identity.pubkey !== ctx.persona) return refuse('unauthorised')
    const before = await this.#run(ctx, tx => this.#with(tx, ctx.persona, async r => r && !replace ? refuse('unauthorised') : ok(r?.device.device ?? null)))
    if (!before.ok) return before
    if (replace && options.expectedDevice !== undefined && before.value !== options.expectedDevice) return refuse('stale')
    const scalar = secp256k1.utils.randomSecretKey()
    try {
      const device = bytesToHex(schnorr.getPublicKey(scalar))
      let credential: DeviceRecord['credential']
      try { credential = await createDeviceCredential({ identity, devicePubkey: device, expiresAt, scope: 'person', now: this.#now }) }
      catch { return refuse('denied') }
      if (!this.#current(ctx)) return refuse('stale')
      let checked: ReturnType<typeof verifyPersonCredential>
      try { checked = verifyPersonCredential(credential, this.#now(), ctx.persona) } catch (e) { return refuse(refusalOf(e)) }
      if (checked.device !== device) return refuse('unauthorised')
      const record: DeviceRecord = { persona: ctx.persona, scalar: bytesToHex(scalar), device, credential, credentialId: checked.id, credentialExpiresAt: checked.expiresAt }
      // Invalidate synchronously before replacement. A failed write also makes
      // old replies stale; it never revives a reply made before replacement.
      if (replace) { this.#signals.invalidate(); this.coordinator.invalidate() }
      const writing = replace ? this.context(ctx.principal, ctx.persona) : ctx
      try {
        return await this.#run(writing, tx => this.#with(tx, ctx.persona, async old => {
          if ((old?.device.device ?? null) !== before.value) return refuse('stale')
          if (old?.retired.includes(device)) return refuse('revoked')
          const retired = old ? [...old.retired, old.device.device] : []
          if (retired.length > 1024) return refuse('busy')
          const r: RecordV1 = { version: 1, persona: ctx.persona, installation: tx.installation, device: record,
            policy: { approved: [], revoked: old ? [...new Set([...old.policy.revoked, old.device.credentialId])] : [] },
            journal: old?.journal ?? [], retired, migrated: old?.migrated ?? false }
          await saveRecord(tx, r)
          return ok(this.#public(record))
        }))
      } finally { record.scalar = '' }
    } finally { scalar.fill(0) }
  }

  /** Source locking precedes destination locking; no other path acquires both.
   * The source marks its one-way destination before the first covered write.
   * Its ciphertext remains available for an interrupted retry, never signing. */
  async migrate(ctx: VaultContext, legacy: MlsVault): Promise<VaultResult<EnrolledDevice>> {
    const target = await this.#run(ctx, tx => this.#with(tx, ctx.persona, async r => {
      if (r && !r.migrated) return refuse('unauthorised')
      return ok({ installation: tx.installation, device: r ? this.#public(r.device) : null })
    }))
    if (!target.ok) return target
    if (target.value.device) return ok(target.value.device)
    return this.#coordinate(ctx, () => legacy.migrateTo(ctx.persona, target.value.installation, this.coordinator, () => this.#current(ctx)))
  }

  async #policy(ctx: VaultContext, change: (r: RecordV1) => VaultResult<void>): Promise<VaultResult<void>> {
    return this.#run(ctx, tx => this.#with(tx, ctx.persona, async r => {
      if (!r) return refuse('unauthorised')
      const answer = change(r)
      if (answer.ok) await saveRecord(tx, r)
      return answer
    }))
  }
  approve(ctx: VaultContext, scope: ConsentScope): Promise<VaultResult<void>> {
    if (!typedScope(scope) || scope.persona !== ctx.persona || scope.principal !== ctx.principal) return Promise.resolve(refuse('malformed'))
    scope = { ...scope }
    return this.#policy(ctx, r => {
      const refusal = this.#device(r)
      if (refusal) return refuse(refusal)
      if (scope.device !== r.device.device) return refuse('unauthorised')
      if (!r.policy.approved.some(s => sameScope(s, scope))) {
        if (r.policy.approved.length >= 1024) return refuse('busy')
        r.policy.approved.push({ ...scope })
      }
      return ok(undefined)
    })
  }
  #invalidateContext(ctx: VaultContext): VaultContext | undefined {
    if (!this.#current(ctx)) return undefined
    this.#signals.invalidate()
    this.coordinator.invalidate()
    return this.context(ctx.principal, ctx.persona)
  }
  withdraw(ctx: VaultContext, scope: ConsentScope): Promise<VaultResult<void>> {
    if (!typedScope(scope) || scope.persona !== ctx.persona || scope.principal !== ctx.principal) return Promise.resolve(refuse('malformed'))
    scope = { ...scope }
    const writing = this.#invalidateContext(ctx)
    if (!writing) return Promise.resolve(refuse('stale'))
    return this.#policy(writing, r => { r.policy.approved = r.policy.approved.filter(s => !sameScope(s, scope)); return ok(undefined) })
  }
  /** A private synchronisation caller must independently verify the
   * credential against its trusted membership or vault record first. */
  async observeCredentialTombstone(ctx: VaultContext, expected: PersonCredential, event: Event): Promise<VaultResult<void>> {
    if (!this.#current(ctx)) return refuse('stale')
    if (!verifyCredentialTombstone(event, expected, this.#now())) return refuse('unauthorised')
    return this.revokeCredential(ctx, expected.id)
  }
  revokeCredential(ctx: VaultContext, credentialId: string): Promise<VaultResult<void>> {
    if (!HEX.test(credentialId)) return Promise.resolve(refuse('malformed'))
    const writing = this.#invalidateContext(ctx)
    if (!writing) return Promise.resolve(refuse('stale'))
    return this.#run(writing, tx => this.#with(tx, writing.persona, async r => {
      if (!r) return refuse('unauthorised')
      if (r.policy.revoked.includes(credentialId)) return ok(undefined)
      if (r.policy.revoked.length >= 4096) return refuse('busy')
      r.policy.revoked.push(credentialId)
      await saveRecord(tx, r)
      return ok(undefined)
    }))
  }

  #leaf(ctx: VaultContext, req: SignLeafBindingRequest, body: Uint8Array, r: RecordV1 | undefined): VaultResult<ConsentScope> {
    const now = this.#now(), refusal = this.#device(r, now)
    if (refusal || !r) return refuse(refusal ?? 'unauthorised')
    if (req.expires_at < now) return refuse('expired')
    if (req.expires_at > now + MAX_OPERATION_SECONDS) return refuse('malformed')
    if (bytesToHex(bindingDigest(body)) !== req.digest) return refuse('malformed')
    try {
      const binding = readUnsignedBinding(body)
      if (bytesToHex(binding.device) !== r.device.device) return refuse('unauthorised')
      checkUnsignedBinding(binding, now, ctx.persona, new Set(r.policy.revoked))
      return ok({ principal: ctx.principal, persona: ctx.persona, device: r.device.device, homeBox: bytesToHex(binding.homeBox), method: SIGN_METHOD })
    } catch (e) { return refuse(refusalOf(e)) }
  }
  #earlier(ctx: VaultContext, req: SignLeafBindingRequest, r: RecordV1): JournalEntry | undefined {
    return r.journal.find(e => e.principal === ctx.principal && e.handle === r.device.device && e.operation === req.operation)
  }
  #replay(ctx: VaultContext, req: SignLeafBindingRequest, body: Uint8Array, r: RecordV1, scope: ConsentScope, e: JournalEntry): VaultResult<SignLeafBindingReply> {
    if (e.bodyHash !== bytesToHex(sha256(body)) || e.digest !== req.digest || e.deadline !== req.expires_at) return refuse('replay')
    if (e.generation !== ctx.generation || e.revision !== ctx.revision) return refuse('stale')
    if (!e.outcome.ok) return refuse('denied')
    if (e.outcome.homeBox !== scope.homeBox || !r.policy.approved.some(s => sameScope(s, scope))) return refuse('unauthorised')
    return ok(Object.freeze({ v: 1, operation: req.operation, digest: req.digest, device: r.device.device, signature: e.outcome.signature }))
  }
  async signLeafBindingV1(ctx: VaultContext, input: unknown, consent: ConsentPrompt): Promise<VaultResult<SignLeafBindingReply>> {
    const shape = signRequestShape(input)
    if (!shape.ok) return shape
    const req = shape.value, body = base64Decode(req.body)
    if (!HEX.test(req.operation) || !HEX.test(req.digest)) return refuse('malformed')
    if (!body) return refuse('malformed')
    const first = await this.#run(ctx, tx => this.#with(tx, ctx.persona, async r => {
      const checked = this.#leaf(ctx, req, body, r)
      if (!checked.ok) return checked
      if (!r) return refuse('unauthorised')
      // The second transaction replays under a fresh confirmation, including
      // denials. An old operation never opens another consent prompt.
      return ok({ scope: checked.value, ask: !this.#earlier(ctx, req, r) && !r.policy.approved.some(s => sameScope(s, checked.value)) })
    }))
    if (!first.ok) return first
    let decision: ConsentDecision = 'approve'
    if (first.value.ask) {
      try { decision = await consent({ ...first.value.scope }) } catch { decision = 'deny' }
    }
    let validBefore = 0
    const answer = await this.#run(ctx, tx => this.#with(tx, ctx.persona, async r => {
      const checked = this.#leaf(ctx, req, body, r)
      if (!checked.ok) return checked
      if (!r) return refuse('unauthorised')
      validBefore = Math.min(r.device.credentialExpiresAt, readUnsignedBinding(body).expiresAt)
      if (!sameScope(checked.value, first.value.scope)) return refuse('stale')
      const earlier = this.#earlier(ctx, req, r)
      if (earlier) return this.#replay(ctx, req, body, r, checked.value, earlier)
      const live = r.journal.filter(e => e.deadline >= this.#now())
      if (live.length >= MAX_JOURNAL_RECORDS) return refuse('busy')
      // A withdrawn existing approval must not be recreated without a prompt.
      if (!first.value.ask && !r.policy.approved.some(s => sameScope(s, checked.value))) return refuse('unauthorised')
      let outcome: JournalEntry['outcome'] = { ok: false, refusal: 'denied' }
      if (decision === 'approve') {
        if (!r.policy.approved.some(s => sameScope(s, checked.value)) && r.policy.approved.length >= 1024) return refuse('busy')
        const scalar = hexToBytes(r.device.scalar)
        try { outcome = { ok: true, signature: bytesToHex(schnorr.sign(hexToBytes(req.digest), scalar, crypto.getRandomValues(new Uint8Array(32)))), homeBox: checked.value.homeBox } }
        finally { scalar.fill(0) }
        if (!r.policy.approved.some(s => sameScope(s, checked.value))) r.policy.approved.push(checked.value)
      }
      live.push({ generation: ctx.generation, revision: ctx.revision, principal: ctx.principal, handle: r.device.device,
        operation: req.operation, bodyHash: bytesToHex(sha256(body)), digest: req.digest, deadline: req.expires_at, outcome })
      r.journal = live
      await saveRecord(tx, r)
      return outcome.ok ? ok(Object.freeze({ v: 1 as const, operation: req.operation, digest: req.digest, device: r.device.device, signature: outcome.signature })) : refuse('denied')
    }))
    if (answer.ok) {
      // A signature may be durably journalled before a slow advance/cleanup
      // crosses its expiry. Keep that decision, but release no expired reply.
      if (!this.#live(validBefore, req.expires_at)) return refuse('expired')
      this.#made.set(answer.value, { ctx, request: leafKey(req), validBefore, deadline: req.expires_at })
    }
    return answer
  }
  acceptSignReply(req: SignLeafBindingRequest, reply: unknown): VaultResult<SignLeafBindingReply> {
    const shape = signRequestShape(req)
    if (!shape.ok) return shape
    const accepted = this.#accept(leafKey(req), reply)
    if (!accepted.ok) return accepted
    const r = reply as SignLeafBindingReply
    try { return schnorr.verify(hexToBytes(r.signature), hexToBytes(req.digest), hexToBytes(r.device)) ? ok(r) : refuse('unauthorised') }
    catch { return refuse('unauthorised') }
  }
  #live(validBefore: number, deadline: number): boolean {
    const now = this.#now()
    return Number.isSafeInteger(now) && now >= 0 && now < validBefore && now <= deadline
  }
  #accept(request: string, reply: unknown): VaultResult<void> {
    const made = typeof reply === 'object' && reply !== null ? this.#made.get(reply) : undefined
    if (!made) return refuse('unauthorised')
    if (!this.#current(made.ctx)) return refuse('stale')
    if (made.request !== request) return refuse('replay')
    return this.#live(made.validBefore, made.deadline) ? ok(undefined) : refuse('expired')
  }

  /** A distinct device-key purpose. Independently reads the complete canonical
   * body and original credential; a protected saved room supplies inviter facts.
   * Reserve before fresh consent. An interrupted prompt stays held, never silently
   * prompts again. Exact signed retries return the same durable signature. */
  async signInvitationV1(ctx: VaultContext, input: unknown, consent: InvitationConsentPrompt): Promise<VaultResult<InvitationSignReply>> {
    ctx = Object.freeze({ ...ctx })
    const req = invitationShape(input), body = req && base64Decode(req.body)
    if (!req || !body) return refuse('malformed')
    const key = invitationKey(req)
    const inspect = async (tx: PersonaReader, r: RecordV1 | undefined): Promise<VaultResult<{ prompt: InvitationConsent; validBefore: number }>> => {
      const reason = this.#device(r), now = this.#now()
      if (reason || !r) return refuse(reason ?? 'unauthorised')
      if (req.expires_at < now) return refuse('expired')
      if (req.expires_at > now + MAX_OPERATION_SECONDS || bytesToHex(invitationDigest(body)) !== req.digest) return refuse('malformed')
      try {
        const parsed = readInvitationSignBody(body, now, ctx.persona, new Set(r.policy.revoked))
        const c = parsed.context, room = await readMlsRoom(tx, req.session), b = room.binding
        if (parsed.credential.id !== r.device.credentialId || parsed.credential.device !== r.device.device ||
            c.inviterDevice !== b.device || c.inviterRz !== b.rendezvousKey || c.groupHome !== b.homeBox ||
            c.groupInstallation !== b.installation || room.profile === 'InvitationAdmins2' || room.invitation?.groupId !== c.groupId || b.credentialId !== r.device.credentialId) return refuse('unauthorised')
        return ok({ prompt: { method: INVITATION_SIGN_METHOD, principal: ctx.principal, persona: ctx.persona, device: r.device.device, homeBox: b.homeBox, context: c },
          validBefore: Math.min(parsed.binding.expiresAt, parsed.credential.expiresAt, c.expiresAt) })
      } catch { return refuse('malformed') }
    }
    let retry = false
    const first = await this.#run(ctx, tx => this.#with(tx, ctx.persona, async r => {
      const checked = await inspect(tx, r); if (!checked.ok) return checked; if (!r) return refuse('unauthorised')
      const journal = r.invitationJournal ??= [], old = journal.find(e => e.operation === req.operation)
      if (old) {
        if (old.request !== key) return refuse('replay')
        if (old.generation !== ctx.generation || old.revision !== ctx.revision) return refuse('stale')
        if (old.state === 'pending') return refuse('busy')
        if (old.state === 'denied') return refuse('denied')
        retry = true; return checked
      }
      if (journal.length >= 64) return refuse('busy')
      journal.push({ request: key, operation: req.operation, generation: ctx.generation, revision: ctx.revision,
        validBefore: checked.value.validBefore, deadline: req.expires_at, state: 'pending' })
      await saveRecord(tx, r)
      return checked
    }))
    if (!first.ok) return first
    let decision: ConsentDecision = 'deny'
    if (!retry) { try { decision = await consent(structuredClone(first.value.prompt)) } catch { /* durable denial */ } }
    const answer = await this.#run<InvitationSignReply>(ctx, tx => this.#with(tx, ctx.persona, async r => {
      const checked = await inspect(tx, r); if (!checked.ok) return checked; if (!r) return refuse('unauthorised')
      const entry = r.invitationJournal?.find(e => e.operation === req.operation)
      if (!entry || entry.request !== key || entry.generation !== ctx.generation || entry.revision !== ctx.revision) return refuse('stale')
      if (entry.state === 'denied') return refuse('denied')
      if (entry.state === 'pending') {
        entry.state = decision === 'approve' ? 'signed' : 'denied'
        if (entry.state === 'signed') {
          const scalar = hexToBytes(r.device.scalar)
          try { entry.signature = bytesToHex(schnorr.sign(hexToBytes(req.digest), scalar, crypto.getRandomValues(new Uint8Array(32)))) }
          finally { scalar.fill(0) }
        }
        await saveRecord(tx, r)
      }
      return entry.state === 'signed' && entry.signature ? ok(Object.freeze({ v: 1 as const, method: INVITATION_SIGN_METHOD,
        operation: req.operation, digest: req.digest, device: r.device.device, signature: entry.signature })) : refuse('denied')
    }))
    if (answer.ok) {
      if (!this.#live(first.value.validBefore, req.expires_at)) return refuse('expired')
      this.#invitationMade.set(answer.value, { ctx, request: key, validBefore: first.value.validBefore, deadline: req.expires_at })
    }
    return answer
  }
  /** Revalidate under the host's already-owned protected transaction after
   * every async boundary. No recursive coordinator or caller freshness flag. */
  async checkInvitationReply(tx: PersonaReader, ctx: VaultContext, req: InvitationSignRequest, reply: unknown): Promise<VaultResult<InvitationSignReply>> {
    const provenance = this.acceptInvitationReply(req, reply)
    if (!provenance.ok) return provenance
    const body = base64Decode(req.body)
    if (!body || !this.#current(ctx)) return refuse('stale')
    try {
      return await this.#with(tx, ctx.persona, async r => {
        const reason = this.#device(r)
        if (reason || !r) return refuse(reason ?? 'unauthorised')
        const parsed = readInvitationSignBody(body, this.#now(), ctx.persona, new Set(r.policy.revoked))
        const room = await readMlsRoom(tx, req.session), c = parsed.context, b = room.binding
        if (bytesToHex(invitationDigest(body)) !== req.digest || parsed.credential.id !== r.device.credentialId || c.inviterDevice !== r.device.device ||
            c.inviterDevice !== b.device || parsed.credential.id !== b.credentialId || c.inviterRz !== b.rendezvousKey ||
            c.groupHome !== b.homeBox || c.groupInstallation !== b.installation || room.profile === 'InvitationAdmins2' || room.invitation?.groupId !== c.groupId ||
            !this.#live(Math.min(parsed.binding.expiresAt, parsed.credential.expiresAt, c.expiresAt), req.expires_at)) return refuse('stale')
        return this.acceptInvitationReply(req, reply)
      })
    } catch { return refuse('malformed') } finally { body.fill(0) }
  }
  acceptInvitationReply(input: InvitationSignRequest, reply: unknown): VaultResult<InvitationSignReply> {
    const req = invitationShape(input)
    const made = reply && typeof reply === 'object' ? this.#invitationMade.get(reply) : undefined
    if (!req || !made) return refuse('unauthorised')
    if (!this.#current(made.ctx)) return refuse('stale')
    if (made.request !== invitationKey(req)) return refuse('replay')
    if (!this.#live(made.validBefore, made.deadline)) return refuse('expired')
    const value = reply as InvitationSignReply
    try { return value.method === INVITATION_SIGN_METHOD && schnorr.verify(hexToBytes(value.signature), hexToBytes(req.digest), hexToBytes(value.device)) ? ok(value) : refuse('unauthorised') }
    catch { return refuse('unauthorised') }
  }

  async signAdminInvitationV2(ctx: VaultContext, input: unknown, consent: AdminInvitationConsentPrompt): Promise<VaultResult<AdminInvitationSignReply>> {
    ctx = Object.freeze({ ...ctx })
    const req = adminInvitationShape(input), body = req && base64Decode(req.body)
    if (!req || !body) return refuse('malformed')
    const key = adminInvitationKey(req)
    const inspect = async (tx: PersonaReader, r: RecordV1 | undefined): Promise<VaultResult<{ prompt: AdminInvitationConsent; validBefore: number }>> => {
      const reason = this.#device(r), now = this.#now()
      if (reason || !r) return refuse(reason ?? 'unauthorised')
      if (req.expires_at < now) return refuse('expired')
      if (req.expires_at > now + MAX_OPERATION_SECONDS || bytesToHex(adminInvitationDigest(body)) !== req.digest) return refuse('malformed')
      try {
        const parsed = readAdminInvitationSignBody(body, now, ctx.persona, new Set(r.policy.revoked))
        const c = parsed.context, room = await readMlsRoom(tx, req.session), b = room.binding
        if (parsed.credential.id !== r.device.credentialId || parsed.credential.device !== r.device.device ||
            c.inviterDevice !== b.device || c.inviterRz !== b.rendezvousKey || c.groupHome !== b.homeBox ||
            c.groupInstallation !== b.installation || room.profile !== 'InvitationAdmins2' || room.invitation?.adminSetCommitment !== c.adminSetCommitment || room.invitation?.groupId !== c.groupId || b.credentialId !== r.device.credentialId) return refuse('unauthorised')
        return ok({ prompt: { method: ADMIN_INVITATION_SIGN_METHOD, principal: ctx.principal, persona: ctx.persona, device: r.device.device, homeBox: b.homeBox, context: c },
          validBefore: Math.min(parsed.binding.expiresAt, parsed.credential.expiresAt, c.expiresAt) })
      } catch { return refuse('malformed') }
    }
    let retry = false
    const first = await this.#run(ctx, tx => this.#with(tx, ctx.persona, async r => {
      const checked = await inspect(tx, r); if (!checked.ok) return checked; if (!r) return refuse('unauthorised')
      const journal = r.invitationJournal ??= [], old = journal.find(e => e.operation === req.operation)
      if (old) {
        if (old.request !== key) return refuse('replay')
        if (old.generation !== ctx.generation || old.revision !== ctx.revision) return refuse('stale')
        if (old.state === 'pending') return refuse('busy')
        if (old.state === 'denied') return refuse('denied')
        retry = true; return checked
      }
      if (journal.length >= 64) return refuse('busy')
      journal.push({ request: key, operation: req.operation, generation: ctx.generation, revision: ctx.revision,
        validBefore: checked.value.validBefore, deadline: req.expires_at, state: 'pending' })
      await saveRecord(tx, r)
      return checked
    }))
    if (!first.ok) return first
    let decision: ConsentDecision = 'deny'
    if (!retry) { try { decision = await consent(structuredClone(first.value.prompt)) } catch { /* durable denial */ } }
    const answer = await this.#run<AdminInvitationSignReply>(ctx, tx => this.#with(tx, ctx.persona, async r => {
      const checked = await inspect(tx, r); if (!checked.ok) return checked; if (!r) return refuse('unauthorised')
      const entry = r.invitationJournal?.find(e => e.operation === req.operation)
      if (!entry || entry.request !== key || entry.generation !== ctx.generation || entry.revision !== ctx.revision) return refuse('stale')
      if (entry.state === 'denied') return refuse('denied')
      if (entry.state === 'pending') {
        entry.state = decision === 'approve' ? 'signed' : 'denied'
        if (entry.state === 'signed') {
          const scalar = hexToBytes(r.device.scalar)
          try { entry.signature = bytesToHex(schnorr.sign(hexToBytes(req.digest), scalar, crypto.getRandomValues(new Uint8Array(32)))) }
          finally { scalar.fill(0) }
        }
        await saveRecord(tx, r)
      }
      return entry.state === 'signed' && entry.signature ? ok(Object.freeze({ v: 1 as const, method: ADMIN_INVITATION_SIGN_METHOD,
        operation: req.operation, digest: req.digest, device: r.device.device, signature: entry.signature })) : refuse('denied')
    }))
    if (answer.ok) {
      if (!this.#live(first.value.validBefore, req.expires_at)) return refuse('expired')
      this.#invitationMade.set(answer.value, { ctx, request: key, validBefore: first.value.validBefore, deadline: req.expires_at })
    }
    return answer
  }
  /** Revalidate under the host's already-owned protected transaction after
   * every async boundary. No recursive coordinator or caller freshness flag. */
  async checkAdminInvitationReply(tx: PersonaReader, ctx: VaultContext, req: AdminInvitationSignRequest, reply: unknown): Promise<VaultResult<AdminInvitationSignReply>> {
    const provenance = this.acceptAdminInvitationReply(req, reply)
    if (!provenance.ok) return provenance
    const body = base64Decode(req.body)
    if (!body || !this.#current(ctx)) return refuse('stale')
    try {
      return await this.#with(tx, ctx.persona, async r => {
        const reason = this.#device(r)
        if (reason || !r) return refuse(reason ?? 'unauthorised')
        const parsed = readAdminInvitationSignBody(body, this.#now(), ctx.persona, new Set(r.policy.revoked))
        const room = await readMlsRoom(tx, req.session), c = parsed.context, b = room.binding
        if (bytesToHex(adminInvitationDigest(body)) !== req.digest || parsed.credential.id !== r.device.credentialId || c.inviterDevice !== r.device.device ||
            c.inviterDevice !== b.device || parsed.credential.id !== b.credentialId || c.inviterRz !== b.rendezvousKey ||
            c.groupHome !== b.homeBox || c.groupInstallation !== b.installation || room.profile !== 'InvitationAdmins2' || room.invitation?.adminSetCommitment !== c.adminSetCommitment || room.invitation?.groupId !== c.groupId ||
            !this.#live(Math.min(parsed.binding.expiresAt, parsed.credential.expiresAt, c.expiresAt), req.expires_at)) return refuse('stale')
        return this.acceptAdminInvitationReply(req, reply)
      })
    } catch { return refuse('malformed') } finally { body.fill(0) }
  }
  acceptAdminInvitationReply(input: AdminInvitationSignRequest, reply: unknown): VaultResult<AdminInvitationSignReply> {
    const req = adminInvitationShape(input)
    const made = reply && typeof reply === 'object' ? this.#invitationMade.get(reply) : undefined
    if (!req || !made) return refuse('unauthorised')
    if (!this.#current(made.ctx)) return refuse('stale')
    if (made.request !== adminInvitationKey(req)) return refuse('replay')
    if (!this.#live(made.validBefore, made.deadline)) return refuse('expired')
    const value = reply as AdminInvitationSignReply
    try { return value.method === ADMIN_INVITATION_SIGN_METHOD && schnorr.verify(hexToBytes(value.signature), hexToBytes(req.digest), hexToBytes(value.device)) ? ok(value) : refuse('unauthorised') }
    catch { return refuse('unauthorised') }
  }

  /** Purpose-specific proof only; the caller's private owner still holds
   * actual child custody and verifies current keeper role before using it.
   * Reserve once under the witness before prompting; never reuse broad scope
   * approvals, silently re-consent a pending row, or evict old operation ids. */
  async signMlsAdmissionProofV4(ctx: VaultContext, raw: unknown, consent: AdmissionProofPrompt): Promise<VaultResult<AdmissionProofReply>> {
    ctx = Object.freeze({ ...ctx })
    const input = admissionProofInput(raw)
    if (!input || typeof ctx.principal !== 'string' || new TextEncoder().encode(JSON.stringify(ctx.principal)).length > 2048 || typeof ctx.revision !== 'string' || new TextEncoder().encode(JSON.stringify(ctx.revision)).length > 256) return refuse('malformed')
    if (this.#admissionPrompts.has(ctx.persona)) return refuse('busy')
    this.#admissionPrompts.add(ctx.persona)
    try {
      const reservation = bytesToHex(crypto.getRandomValues(new Uint8Array(32)))
      let plan: AdmissionProofPlan | undefined
      const first = await this.#run<{ replay: AdmissionProofReply | null }>(ctx, tx => this.#with(tx, ctx.persona, async r => {
        const checked = this.#admission(ctx, input, r)
        if (!checked.ok) return checked
        plan = checked.value
        const entries = await readAdmissionProofJournal(tx, ctx.persona)
        const earlier = entries.find(e => e.role === input.role && e.operation === plan!.consent.operation)
        if (earlier) {
          const replay = this.#admissionReplay(ctx, plan, earlier)
          return replay.ok ? ok({ replay: replay.value }) : replay
        }
        if (entries.length >= MAX_ADMISSION_PROOF_RECORDS || entries.some(e => e.outcome === 'pending' && e.deadline > this.#now())) return refuse('busy')
        const c = plan.consent
        entries.push({ principal: ctx.principal, role: c.role, operation: c.operation, coreDigest: c.coreDigest, eventId: c.eventId,
          device: c.device, credentialId: c.credentialId, createdAt: plan.template.created_at, deadline: c.deadline, generation: ctx.generation,
          revision: ctx.revision, reservation, outcome: 'pending' })
        await saveAdmissionProofJournal(tx, ctx.persona, entries)
        return ok({ replay: null })
      }))
      if (!first.ok) return first
      if (!plan) return refuse('stale')
      const captured = plan as AdmissionProofPlan
      if (!this.#current(ctx)) return refuse('stale')
      if (!this.#admissionLive(ctx, captured.consent.deadline)) return refuse('expired')
      if (first.value.replay) return this.#admissionMade(ctx, captured, first.value.replay)
      let decision: 'approve' | 'deny'
      try { decision = await consent(captured.consent) } catch { return refuse(this.#current(ctx) ? 'busy' : 'stale') }
      if (decision !== 'approve' && decision !== 'deny') return refuse('busy')
      if (!this.#current(ctx)) return refuse('stale')
      if (!this.#admissionLive(ctx, captured.consent.deadline)) return refuse('expired')
      const result = await this.#run(ctx, tx => this.#with(tx, ctx.persona, async r => {
        const checked = this.#admission(ctx, input, r)
        if (!checked.ok) return checked
        const current = checked.value
        if (current.key !== captured.key) return refuse('stale')
        const entries = await readAdmissionProofJournal(tx, ctx.persona)
        const entry = entries.find(e => e.role === input.role && e.operation === captured.consent.operation)
        if (!entry || entry.reservation !== reservation || !matchingAdmissionProof(entry, current)) return refuse('replay')
        if (entry.generation !== ctx.generation || entry.revision !== ctx.revision || entry.outcome !== 'pending') return refuse('stale')
        if (!this.#admissionLive(ctx, current.consent.deadline) || !r) return refuse('expired')
        if (decision !== 'approve') {
          entry.outcome = 'denied'
          await saveAdmissionProofJournal(tx, ctx.persona, entries)
          return refuse('denied')
        }
        const scalar = hexToBytes(r.device.scalar)
        try {
          const event = finalizeEvent(current.template, scalar)
          if (event.pubkey !== current.consent.device || event.id !== current.consent.eventId) return refuse('unauthorised')
          entry.outcome = { event: admissionProofWire(event) }
        } finally { scalar.fill(0) }
        await saveAdmissionProofJournal(tx, ctx.persona, entries)
        return ok(admissionProofReply(entry))
      }))
      return result.ok ? this.#admissionMade(ctx, captured, result.value) : result
    } finally { this.#admissionPrompts.delete(ctx.persona) }
  }
  #admission(ctx: VaultContext, input: AdmissionProofInput, r: RecordV1 | undefined): VaultResult<AdmissionProofPlan> {
    const reason = this.#device(r)
    if (reason || !r) return refuse(reason ?? 'unauthorised')
    try { return ok(admissionProofPlan(input, ctx, r.device, r.policy.revoked, this.#now())) }
    catch { return refuse('malformed') }
  }
  #admissionLive(ctx: VaultContext, deadline: number): boolean {
    const now = this.#now()
    return this.#current(ctx) && Number.isSafeInteger(now) && now >= 0 && now < deadline
  }
  #admissionReplay(ctx: VaultContext, plan: AdmissionProofPlan, entry: AdmissionProofEntry): VaultResult<AdmissionProofReply> {
    if (entry.principal !== ctx.principal || !matchingAdmissionProof(entry, plan)) return refuse('replay')
    if (entry.generation !== ctx.generation || entry.revision !== ctx.revision) return refuse('stale')
    if (entry.outcome === 'pending') return refuse('busy')
    if (entry.outcome === 'denied') return refuse('denied')
    return ok(admissionProofReply(entry))
  }
  #admissionMade(ctx: VaultContext, plan: AdmissionProofPlan, reply: AdmissionProofReply): VaultResult<AdmissionProofReply> {
    if (!this.#current(ctx)) return refuse('stale')
    if (!this.#admissionLive(ctx, plan.consent.deadline)) return refuse('expired')
    this.#made.set(reply, { ctx, request: plan.key, validBefore: plan.consent.deadline, deadline: plan.consent.deadline })
    return ok(reply)
  }
  /** This checks proof provenance, never keeper role or admission authority.
   * Only promoted replies from this current vault may complete the owner's
   * captured operation. A copy/cast, another tuple or an expired reply holds. */
  acceptAdmissionProofReply(input: unknown, reply: unknown): VaultResult<AdmissionProofReply> {
    const request = admissionProofInput(input)
    const made = typeof reply === 'object' && reply !== null ? this.#made.get(reply) : undefined
    if (!request || !made) return refuse('unauthorised')
    if (!this.#current(made.ctx)) return refuse('stale')
    if (!this.#admissionLive(made.ctx, made.deadline)) return refuse('expired')
    const r = reply as AdmissionProofReply
    try {
      const proof = admissionProofEvent(r.event)
      const core = JSON.parse(request.core) as unknown[]
      // Revalidate this canonical core and transient invitation. The complete
      // tuple is already authenticated by the private reply's signed event id.
      const template = admissionProofTemplates(request, this.#now())
      if (request.role !== r.role || template.pubkey !== r.device || proof.id !== template.id || admissionProofKey(r) !== made.request) return refuse('replay')
      if (core[request.role === 'keeper-device' ? 7 : 5] !== r.operation) return refuse('replay')
      return ok(r)
    } catch { return refuse('malformed') }
  }

  /** One fresh, operation-specific consent. No persisted box/leaf approval
   * authorises disclosure of the transmitting device to a keeper inbox. */
  async signKeeperInboxAuthV1(ctx: VaultContext, input: unknown, consent: KeeperInboxAuthPrompt, operationCurrent: () => boolean): Promise<VaultResult<KeeperInboxAuthReply>> {
    ctx = Object.freeze({ ...ctx })
    const req = keeperInboxAuthRequest(input)
    if (!req || typeof consent !== 'function' || typeof operationCurrent !== 'function') return refuse('malformed')
    const key = keeperInboxAuthKey(req)
    const current = () => { try { return operationCurrent() === true && this.#current(ctx) } catch { return false } }
    if (!current()) return refuse('stale')
    if (this.#keeperPrompts.has(key) || this.#keeperPrompts.size >= 64) return refuse('busy')
    this.#keeperPrompts.add(key)
    try {
      const first = await this.#look(ctx, tx => this.#with(tx, ctx.persona, async r => {
        const refusal = this.#keeperDevice(req, r, current)
        return refusal || !r ? refuse(refusal ?? 'unauthorised') : ok({ device: r.device.device, credential: r.device.credentialId })
      }))
      if (!first.ok) return first
      if (!current()) return refuse('stale')
      let decision: ConsentDecision
      try { decision = await consent(Object.freeze({ purpose: 'keeper-inbox-deposit-auth' as const,
        principal: ctx.principal, persona: ctx.persona, device: first.value.device, box: req.box,
        keeper: req.keeper, permissionId: req.permission.id, deadline: req.expires_at, grant: keeperInboxPermissionGrant(req), destination: keeperInboxDestination(req.box), current })) }
      catch { decision = 'deny' }
      if (!current()) return refuse('stale')
      if (decision !== 'approve') return refuse('denied')
      let validBefore = 0
      const answer = await this.#look(ctx, tx => this.#with(tx, ctx.persona, async r => {
        const refusal = this.#keeperDevice(req, r, current)
        if (refusal || !r) return refuse(refusal ?? 'unauthorised')
        if (r.device.device !== first.value.device || r.device.credentialId !== first.value.credential) return refuse('stale')
        validBefore = Math.min(r.device.credentialExpiresAt, keeperInboxPermissionExpiration(req))
        const scalar = hexToBytes(r.device.scalar)
        try {
          const event = finalizeEvent({ kind: 22242, created_at: this.#now(), content: '',
            tags: [['relay', keeperInboxDestination(req.box)], ['challenge', req.challenge]] }, scalar)
          for (const tag of event.tags) Object.freeze(tag)
          Object.freeze(event.tags); Object.freeze(event)
          return ok(Object.freeze({ v: 1 as const, device: r.device.device, event }))
        } finally { scalar.fill(0) }
      }))
      if (!answer.ok) return answer
      if (!current()) return refuse('stale')
      const now = this.#now()
      if (!this.#live(validBefore, req.expires_at) || !keeperInboxPermissionLive(req, now)) return refuse('expired')
      if (now < this.#keeperClockFloor) return refuse('busy')
      this.#keeperMade.set(answer.value, { ctx, request: key, device: first.value.device, credential: first.value.credential,
        validBefore, deadline: req.expires_at, current })
      return answer
    } finally { this.#keeperPrompts.delete(key) }
  }
  #keeperDevice(req: KeeperInboxAuthRequest, r: RecordV1 | undefined, current: () => boolean): VaultRefusal | undefined {
    if (!current()) return 'stale'
    const now = this.#now(), refusal = this.#device(r, now)
    if (refusal || !r) return refusal ?? 'unauthorised'
    if (!keeperInboxPermissionLive(req, now)) return 'expired'
    if (now < this.#keeperClockFloor) return 'busy'
    this.#keeperClockFloor = now
    if (keeperInboxPermissionDevice(req) !== r.device.device) return 'unauthorised'
    return undefined
  }
  /** Accept only the exact in-memory reply, with another confirmed credential
   * check immediately before the caller transmits it over its private route. */
  async acceptKeeperInboxAuthReply(input: KeeperInboxAuthRequest, reply: unknown): Promise<VaultResult<KeeperInboxAuthReply>> {
    const req = keeperInboxAuthRequest(input)
    if (!req) return refuse('malformed')
    const made = typeof reply === 'object' && reply !== null ? this.#keeperMade.get(reply) : undefined
    if (!made) return refuse('unauthorised')
    if (!made.current()) return refuse('stale')
    if (made.request !== keeperInboxAuthKey(req)) return refuse('replay')
    if (!this.#live(made.validBefore, made.deadline)) return refuse('expired')
    const checked = await this.#look(made.ctx, tx => this.#with(tx, made.ctx.persona, async r => {
      const refusal = this.#keeperDevice(req, r, made.current)
      if (refusal || !r) return refuse(refusal ?? 'unauthorised')
      return r.device.device === made.device && r.device.credentialId === made.credential ? ok(undefined) : refuse('stale')
    }))
    if (!checked.ok) return checked
    if (!made.current()) return refuse('stale')
    if (!this.#live(made.validBefore, made.deadline) || !keeperInboxPermissionLive(req, this.#now())) return refuse('expired')
    if (this.#now() < this.#keeperClockFloor) return refuse('busy')
    return ok(reply as KeeperInboxAuthReply)
  }

  async signBoxRequestV1(ctx: VaultContext, input: unknown, consent: ConsentPrompt): Promise<VaultResult<BoxReply>> {
    const req = boxRequest(input)
    if (!req) return refuse('malformed')
    const first = await this.#look(ctx, tx => this.#with(tx, ctx.persona, async r => {
      const refusal = this.#device(r)
      if (refusal || !r) return refuse(refusal ?? 'unauthorised')
      const scope: ConsentScope = { principal: ctx.principal, persona: ctx.persona, device: r.device.device, homeBox: req.box, method: BOX_METHOD }
      return ok({ scope, approved: r.policy.approved.some(s => sameScope(s, scope)) })
    }))
    if (!first.ok) return first
    if (!first.value.approved) {
      let decision: ConsentDecision
      try { decision = await consent({ ...first.value.scope }) } catch { decision = 'deny' }
      if (!this.#current(ctx)) return refuse('stale')
      if (decision !== 'approve') return refuse('denied')
      const saved = await this.approve(ctx, first.value.scope)
      if (!saved.ok) return saved
    }
    let validBefore = 0, deadline = 0
    const answer = await this.#look(ctx, tx => this.#with(tx, ctx.persona, async r => {
      const now = this.#now(), refusal = this.#device(r, now)
      if (refusal || !r) return refuse(refusal ?? 'unauthorised')
      if (r.device.device !== first.value.scope.device || !r.policy.approved.some(s => sameScope(s, first.value.scope))) return refuse('unauthorised')
      if (now < this.#boxClockFloor) return refuse('busy')
      this.#boxClockFloor = now
      validBefore = r.device.credentialExpiresAt
      const key = ctx.persona + '|' + r.device.device + '|' + boxKey(req)
      for (const [k, at] of this.#boxTimes) if (at < now) this.#boxTimes.delete(k)
      if (!this.#boxTimes.has(key) && this.#boxTimes.size >= 1024) return refuse('busy')
      const created_at = Math.max(now, (this.#boxTimes.get(key) ?? now - 1) + 1)
      if (created_at > now + 30) return refuse('busy')
      this.#boxTimes.set(key, created_at)
      deadline = created_at + 120
      const scalar = hexToBytes(r.device.scalar)
      try {
        const event = finalizeEvent({ kind: 27235, created_at, content: '', tags: [
          ['u', `http://${base32.encode(hexToBytes(req.box)).replace(/=+$/, '').toLowerCase()}${req.path}`],
          ['method', req.method], ['payload', req.payload],
        ] }, scalar)
        return ok(Object.freeze({ v: 1 as const, device: r.device.device, authorization: 'Nostr ' + base64Encode(new TextEncoder().encode(JSON.stringify(event))) }))
      } finally { scalar.fill(0) }
    }))
    if (answer.ok) {
      if (!this.#live(validBefore, deadline)) return refuse('expired')
      if (this.#now() < this.#boxClockFloor) return refuse('busy')
      this.#made.set(answer.value, { ctx, request: boxKey(req), validBefore, deadline })
    }
    return answer
  }
  acceptBoxReply(req: BoxRequest, reply: unknown): VaultResult<BoxReply> {
    if (!boxRequest(req)) return refuse('malformed')
    const accepted = this.#accept(boxKey(req), reply)
    return accepted.ok ? ok(reply as BoxReply) : accepted
  }
}

/** Only the exact contracted routes, no query, alternate encoding or body on
 * the two empty-body routes. The caller cannot provide an event or its time. */
export function boxRequest(value: unknown): BoxRequest | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  if (Object.keys(value).sort().join(',') !== 'box,method,path,payload,v') return undefined
  const r = value as BoxRequest
  if (r.v !== 1 || typeof r.box !== 'string' || !HEX.test(r.box) || typeof r.payload !== 'string' || !HEX.test(r.payload) || typeof r.path !== 'string') return undefined
  const id = '[0-9a-f]{64}', attempt = '(0|[1-9][0-9]{0,9})'
  const routes: [string, RegExp][] = [
    ['PUT', new RegExp(`^/vmls/v1/mailboxes/${id}/records$`)],
    ['POST', /^\/vmls\/v1\/(fetch|ack)$/],
    ['PUT', new RegExp(`^/vmls/v1/packages/${id}$`)], ['DELETE', new RegExp(`^/vmls/v1/packages/${id}$`)],
    ['PUT', new RegExp(`^/vmls/v1/slots/${id}/${attempt}$`)], ['POST', new RegExp(`^/vmls/v1/slots/${id}/${attempt}/status$`)],
    ['GET', /^\/vmls\/v1\/capabilities$/],
  ]
  if (!routes.some(([method, path]) => {
    const matched = path.exec(r.path)
    return method === r.method && matched && matched[0] === r.path && (!r.path.includes('/slots/') || Number(matched[1]) <= 0xffff_ffff)
  }) || (['GET', 'DELETE'].includes(r.method) && r.payload !== EMPTY)) return undefined
  return { v: 1, box: r.box, method: r.method, path: r.path, payload: r.payload }
}

/** The seal authenticates bytes, not schema. Reject readable unsupported or
 * incomplete records; never substitute an empty journal/policy/device. */
function validateRecord(r: RecordV1, persona: string, installation: string): void {
  const invalid = () => { throw new PersonaStorageError('invalid') }
  if (!r || r.version !== 1 || r.persona !== persona || r.installation !== installation || typeof r.migrated !== 'boolean') invalid()
  const d = r.device
  if (!d || d.persona !== persona || !HEX.test(d.scalar) || !HEX.test(d.device) || !HEX.test(d.credentialId) || !Number.isSafeInteger(d.credentialExpiresAt)) invalid()
  const scalar = hexToBytes(d.scalar)
  try { if (bytesToHex(schnorr.getPublicKey(scalar)) !== d.device) invalid() } finally { scalar.fill(0) }
  // Check the credential at its issue time, preserving expired credentials
  // for revocation/recovery; signing checks the current clock separately.
  const credential = verifyPersonCredential(d.credential, d.credential.created_at, persona)
  if (credential.device !== d.device || credential.id !== d.credentialId || credential.expiresAt !== d.credentialExpiresAt) invalid()
  if (!r.policy || !Array.isArray(r.policy.approved) || !Array.isArray(r.policy.revoked) || !Array.isArray(r.retired) || !Array.isArray(r.journal)) invalid()
  if (r.policy.approved.length > 1024 || r.policy.revoked.length > 4096 || r.retired.length > 1024 || r.journal.length > MAX_JOURNAL_RECORDS) invalid()
  if (r.policy.approved.some(s => !typedScope(s) || s.persona !== persona) || r.policy.revoked.some(x => !HEX.test(x)) || r.retired.some(x => !HEX.test(x)) || r.retired.includes(d.device)) invalid()
  if (r.invitationJournal !== undefined) {
    if (!Array.isArray(r.invitationJournal) || r.invitationJournal.length > 64) invalid()
    const operations = new Set<string>()
    for (const e of r.invitationJournal) {
      if (!e || !HEX.test(e.operation) || operations.has(e.operation) || typeof e.request !== 'string' || e.request.length > 18000 || !Number.isSafeInteger(e.generation) || e.generation < 0 || typeof e.revision !== 'string' ||
          !Number.isSafeInteger(e.validBefore) || !Number.isSafeInteger(e.deadline) || !['pending', 'denied', 'signed'].includes(e.state) ||
          (e.state === 'signed' ? typeof e.signature !== 'string' || !/^[0-9a-f]{128}$/.test(e.signature) : e.signature !== undefined)) invalid()
      operations.add(e.operation)
    }
  }
  const ids = new Set<string>()
  for (const e of r.journal) {
    if (!e || !Number.isSafeInteger(e.generation) || e.generation < 0 || (e.revision !== undefined && typeof e.revision !== 'string') || typeof e.principal !== 'string' || !e.principal || !HEX.test(e.handle) || !HEX.test(e.operation) || !HEX.test(e.bodyHash) || !HEX.test(e.digest) || !Number.isSafeInteger(e.deadline) || e.deadline < 0 || !e.outcome) invalid()
    const id = JSON.stringify([e.principal, e.handle, e.operation])
    if (ids.has(id)) invalid(); ids.add(id)
    if (e.outcome.ok === true) {
      if (typeof e.outcome.signature !== 'string' || !/^[0-9a-f]{128}$/.test(e.outcome.signature) || !HEX.test(e.outcome.homeBox) || !schnorr.verify(hexToBytes(e.outcome.signature), hexToBytes(e.digest), hexToBytes(e.handle))) invalid()
    } else if (e.outcome.ok !== false || e.outcome.refusal !== 'denied') invalid()
  }
}

async function readRecord(tx: PersonaReader, persona: string): Promise<RecordV1 | undefined> {
  const bytes = await tx.readVault(RECORD)
  if (!bytes) return undefined
  try {
    const r = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as RecordV1
    validateRecord(r, persona, tx.installation)
    return r
  } catch { throw new InvalidPersonaRecord('The stored MLS vault record is unsupported or damaged.') }
}

async function saveRecord(tx: PersonaTransaction, r: RecordV1): Promise<void> {
  validateRecord(r, r.persona, tx.installation)
  const bytes = new TextEncoder().encode(JSON.stringify(r))
  try { await tx.putVault(RECORD, bytes) } finally { bytes.fill(0) }
}

/** Internal migration sink: consumes legacy plaintext but returns only public
 * device metadata. There is no callback-based scalar export on either vault. */
export async function importLegacyVault(tx: PersonaTransaction, persona: string, records: { device: DeviceRecord; policy: PolicyRecord; journal: JournalEntry[] }): Promise<VaultResult<EnrolledDevice>> {
  const existing = await readRecord(tx, persona)
  try {
    if (existing && !existing.migrated) return refuse('unauthorised')
    if (!existing) {
      await saveRecord(tx, { version: 1, persona, installation: tx.installation, ...records, retired: [], migrated: true })
    }
    const d = existing?.device ?? records.device
    return ok({ persona, device: d.device, credentialId: d.credentialId, credentialExpiresAt: d.credentialExpiresAt })
  } finally { if (existing) existing.device.scalar = '' }
}
