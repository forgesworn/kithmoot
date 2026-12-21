import { mlsDestination } from '../../src/room-mls-move.js'
import { withAdminStorageEvidenceGate } from './mls-admin-storage-evidence-gate.js'
import { storageOutboxTransaction } from './mls-storage-inbox.js'
import { adminStorageRequestTarget, isolateLegacyStorageRequests, retainAdminStorageRequest, withAdminStorageRequestGate, type AdminStorageRequestSelection } from './mls-admin-storage-request.js'
import { mlsStandaloneRevocationOperation } from './mls-revocation-binding.js'
import { admin2ProductSelected, roomProfileAllowed, selectedRoomCreateOptions } from './mls-invitation-profile.js'
import type { Session as AdminSession, PendingAdminInvitation, VmlsAdminInvitationSignRequestV2, Capability as AdminCapability, AdminIntroduction, PendingAdminIntroduction, Platform as AdminPlatform } from '../admin2-native/vmls_wasm.js'
import type * as VaultWasm from '../public/vmls-wasm/vmls_wasm.js'
import { adminInvitationPreviewEnabled, loadAdminInvitationEngine, adminUsesVaultPolicy } from './mls-admin-invitation-engine.js'
import { ADMIN_INVITATION_SIGN_METHOD, readAdminInvitationContext, adminInvitationContextCommitment } from '../../src/vmls/admin-invitation.js'
import { awaitingWelcome, derivedSafetyWords, dropStaleSafetyWords, recordSafetyWords, rememberDerivedSafetyWords, rememberRecordedReply, replyRecorded, requireSafetyWords, safetyWordsKey, safetyWordsRequired, safetyWordsState, type SafetyWordsDecision, type SafetyWordsState } from './mls-safety-words-gate.js'
import { safetyWords, safetyWordsBinding, type SafetyWordRole, type SafetyWordsTranscript } from './mls-safety-words.js'
import { currentAdminRoles, changedAdminLeaves } from './mls-admin-roles.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { sha256 } from '@noble/hashes/sha2.js'
import type { Capability, Session, VmlsSignRequest, VmlsEcdhRequest, VmlsSnapshot, VmlsRemoval, VmlsGrantRef, VmlsGrant,
  VmlsMlsState, VmlsCredentialState, VmlsGrantState, VmlsClaim, VmlsNextRemoval } from '../public/vmls-wasm/vmls_wasm.js'
import type { RendezvousReceipt, RendezvousVault } from './rendezvous-vault.js'
import { withMlsRendezvous } from './mls-rendezvous-custody.js'
import { invitationRegistrationRequest, verifyInvitationRegistrationReceipt } from './mls-invitation-package.js'
import { loadInvitationEngine, invitationPreviewEnabled } from './mls-invitation-engine.js'
import { invitationAnchor, invitationRestart } from './mls-invitation-continuity.js'
import { INVITATION_SIGN_METHOD, readInvitationContext, invitationContextCommitment } from '../../src/vmls/invitation.js'
import type { MlsRendezvousCustody } from './mls-rendezvous-custody.js'
import { loadMlsEngine } from './mls-engine.js'
import { CoordinatedMlsVault, type AdminInvitationSignRequest, type AdminInvitationConsentPrompt, type InvitationSignRequest, type InvitationConsentPrompt } from './mls-coordinated-vault.js'
import { base64Encode, type ConsentPrompt, type SignLeafBindingRequest, type SignLeafBindingReply, type VaultContext, type VaultResult } from './mls-vault.js'
import { BrowserPersonaCoordinator, InvalidPersonaRecord, type PersonaReader } from './mls-persona-coordinator.js'
import { BrowserMlsSessionHost, StaleMlsOperation, type HostedMlsResult, type HostedMlsStep, type MlsSessionContext, type MlsSessionEdits } from './mls-session-host.js'
import { alreadySent, appendMlsHistory, rememberMlsOrdering, rememberSentRecords, createMlsRoom, readMlsRoom, saveMlsRoom, mlsHistory, mlsRoomIds, MlsRoomRefused, type MlsPackageRoute, type MlsRoomRecord } from './mls-room-store.js'
import { MAX_MLS_REMOVALS, readMlsMembership, removalBytes, saveMlsMembership, type MlsRemovalRecord } from './mls-membership-store.js'
import { MlsRevocationOutboxFull, rememberStandaloneRevocations } from './mls-revocation-outbox.js'
import { BrowserMlsBoxClient, type BoxAnswer } from './mls-box-client.js'
import { vmlsMemberGrantReference } from '../../src/vmls-revocation-request.js'
import { withMlsDeviceAdmissionGate } from './mls-device-admission-gate.js'
import { mlsPendingAddMatches, verifyMlsPriorAddRemoval, type MlsPendingAdd } from './mls-pending-add.js'

export interface MlsRoomContext { vault: VaultContext; rendezvousKey: string; current(): boolean; sessionId?: string; experimentalInvitation?: boolean; experimentalAdminInvitation?: boolean }
export interface MlsJoinOptions {
  /** Account authenticated as the keeper by the accepted invitation answer. */
  operation: string; name: string; expectedGroupId: string; homeBox: string; introductionBox: string; adderRz: string; keeper: string; counter: bigint; expiresAt: number
  rendezvous: RendezvousReceipt
}
export type MlsRoomResult<T> = HostedMlsResult<T> | { state: 'refused'; reason: string }
export type MlsAddResult = MlsRoomResult<MlsRoomEffect> | { state: 'transport'; answer: Exclude<BoxAnswer<{ fresh: boolean }>, { state: 'ok' }> }
interface EngineStep { snapshot: VmlsSnapshot | null; events: any[]; outbound: any[] }
export interface MlsSendEffect extends MlsRoomEffect { operation: string }
export interface MlsRoomEffect { events: any[]; outbound: any[]; ack?: any; outcome?: any; session: string; generation: string; registrationRequest?: Uint8Array; expiresAt?: number }
export interface MlsRemovalStatus {
  operation: string; session: string; kind: 'device' | 'person'; target: string; compromised: boolean; createdAt: number
  leaves: string[]
  attempts: number; failure: string | null; mls: VmlsMlsState; credential: VmlsCredentialState; grants: VmlsGrant[]
  claim: VmlsClaim; claimCopy: string | undefined; next: VmlsNextRemoval
  request?: { keeper: string; device: string; sessions: string[]; boxes: string[] }
}
export interface MlsRemovalEffect extends MlsRoomEffect { membership: MlsRemovalStatus }
export interface MlsMemberStatus {
  leafId: string
  identity: string
  device: string
  homeBox: string
  bindingExpiresAt: number
  own: boolean
  pending: boolean
}
const hex = (v: string) => /^[0-9a-f]{64}(?![\s\S])/.test(v)
const exactKeys = (value: object, keys: string) => Object.keys(value).sort().join(',') === keys
const validRequest = (value: unknown): value is NonNullable<MlsRemovalRecord['request']> => {
  if (!value || typeof value !== 'object' || !exactKeys(value, 'boxes,device,keeper,sessions')) return false
  const request = value as NonNullable<MlsRemovalRecord['request']>
  return hex(request.keeper) && hex(request.device) && Array.isArray(request.sessions) && request.sessions.length >= 1 && request.sessions.length <= 64 &&
    request.sessions.every(hex) && new Set(request.sessions).size === request.sessions.length &&
    Array.isArray(request.boxes) && request.boxes.length >= 1 && request.boxes.length <= 64 && request.boxes.every(hex) &&
    new Set(request.boxes).size === request.boxes.length
}
const validGrantState = (value: unknown): value is VmlsGrantState => {
  if (!value || typeof value !== 'object' || typeof (value as VmlsGrantState).type !== 'string') return false
  const state = value as VmlsGrantState
  return state.type === 'NotAuthorised'
    ? exactKeys(state, 'requested,type') && typeof state.requested === 'boolean'
    : ['Pending', 'Revoked', 'Failed'].includes(state.type) && exactKeys(state, 'type')
}
const checked = <T>(r: VaultResult<T>): T => { if (!r.ok) throw new MlsRoomRefused(r.refusal); return r.value }
const request = (r: VmlsSignRequest): SignLeafBindingRequest => ({ v: 1, operation: bytesToHex(r.operation), body: base64Encode(r.body), digest: bytesToHex(r.digest), expires_at: Number(r.expiresAt) })
const effect = (s: Session, step: EngineStep, extra = {}): HostedMlsStep<MlsRoomEffect> => ({ snapshot: step.snapshot, value: { session: bytesToHex(s.id()), generation: String(s.generation()), events: step.events, outbound: step.outbound, ...extra } })
const grantKey = (grant: VmlsGrantRef) => ({ node: bytesToHex(grant.node), grant: bytesToHex(grant.grant), keeper: grant.keeper })
const removalStatus = (record: MlsRemovalRecord, removal: VmlsRemoval, session: Session): MlsRemovalStatus => ({
  operation: record.operation, session: record.session, kind: record.kind, target: record.target, compromised: record.compromised,
  leaves: removal.leafIds().map(bytesToHex).sort(),
  createdAt: record.createdAt, attempts: record.attempts, failure: record.failure, mls: removal.mls(), credential: removal.credential(),
  grants: removal.grants(), claim: removal.claim(), claimCopy: removal.claimCopy(), next: removal.next(session),
  ...(record.request ? { request: structuredClone(record.request) } : {}),
})
const memberStatuses = (session: Session): MlsMemberStatus[] => (session.members() as any[]).map(info => ({
  leafId: bytesToHex(info.member.leafId), identity: bytesToHex(info.member.identity), device: bytesToHex(info.member.device),
  homeBox: bytesToHex(info.homeBox), bindingExpiresAt: Number(info.bindingExpiresAt), own: info.own, pending: info.pending,
}))
const removalEffectValue = (session: Session, removal: VmlsRemoval, record: MlsRemovalRecord): MlsRemovalEffect => ({
  session: bytesToHex(session.id()), generation: String(session.generation()), events: [], outbound: [], membership: removalStatus(record, removal, session),
})
const removalEffect = (session: Session, step: EngineStep, membership: MlsRemovalStatus): HostedMlsStep<MlsRemovalEffect> => ({
  snapshot: step.snapshot, value: { session: bytesToHex(session.id()), generation: String(session.generation()), events: step.events, outbound: step.outbound, membership },
})
function decodeRemoval(wasm: Awaited<ReturnType<typeof loadMlsEngine>>, record: MlsRemovalRecord,
  authority: { keeper?: string; persona: string }): VmlsRemoval {
  const bytes = removalBytes(record)
  let removal: VmlsRemoval | undefined
  try {
    removal = wasm.removalDecode(bytes)
    const person = removal.personIdentity(), leaves = removal.leafIds().map(bytesToHex)
    if (bytesToHex(removal.sessionId()) !== record.session ||
        (record.kind === 'device' && (person !== undefined || leaves.length !== 1 || leaves[0] !== record.target)) ||
        (record.kind === 'person' && (person === undefined || bytesToHex(person) !== record.target))) {
      throw new InvalidPersonaRecord('Membership journal binding differs')
    }
    if (record.request) {
      const expected = record.request.boxes.map(node => ({ node, grant: vmlsMemberGrantReference(node, record.request!.device), keeper: false }))
      const actual = removal.grants().map(item => grantKey(item.grant))
      if (!authority.keeper || record.request.keeper !== authority.keeper || record.request.keeper === authority.persona ||
          JSON.stringify(record.request.sessions) !== JSON.stringify([record.session]) || JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new InvalidPersonaRecord('Membership revocation request binding differs')
      }
    } else if (removal.grants().some(item => !item.grant.keeper)) {
      throw new InvalidPersonaRecord('Unbound member revocation grant')
    }
    return removal
  } catch (error) {
    try { removal?.free() } catch { /* preserve the record failure */ }
    if (error instanceof InvalidPersonaRecord) throw error
    throw new InvalidPersonaRecord('Membership journal cannot be decoded')
  } finally { bytes.fill(0) }
}
const DEFERRED_REMOVAL = new Set(['CommitInFlight', 'UpdateRequired', 'AwaitingCommitAck', 'OutboxFull', 'Callback'])
/** A successful authenticated box request permits 120 seconds of clock skew.
 * Wait beyond that entire window before treating a saved package route as
 * impossible to use at the box. */
export const MLS_PACKAGE_EXPIRY_SKEW_SECONDS = 120
/** Only an explicit new user action may allocate an operation inside the
 * witnessed room transaction. Retries must supply the original string. */
export const NEW_MLS_SEND = Symbol('new MLS send')
function freeCapabilities(capabilities: Capability[]): void {
  let failure: unknown
  for (const capability of capabilities) try { capability.free() } catch (error) { failure ??= error }
  if (failure) throw failure
}
class PackageRegistrationStopped extends Error {
  constructor(readonly answer: Exclude<BoxAnswer<{ fresh: boolean }>, { state: 'ok' }>) { super('MLS package registration stopped') }
}
async function assertMembershipMutationAllowed(tx: PersonaReader, wasm: Awaited<ReturnType<typeof loadMlsEngine>>, session: string,
  room: MlsRoomRecord, persona: string, active: Session): Promise<void> {
  const journal = await readMlsMembership(tx)
  if (journal.inbox && journal.inbox.keeper !== persona) throw new InvalidPersonaRecord('Keeper mutation hold belongs to another persona')
  // The operator's witnessed approval closes the interval before the exact
  // Remove journal is recorded. Grant failure or request expiry cannot release
  // this hold. The fresh witnessed roster must no longer contain the device.
  for (const prompt of journal.inbox?.prompts ?? []) if (prompt.approval && ['approved', 'done'].includes(prompt.state)) {
    if (room.keeper === persona && memberStatuses(active).some(member => member.device === prompt.request.device)) throw new MlsRoomRefused('compromised-removal')
    if (prompt.approval.unresolvedLegacyAddRooms?.includes(session)) throw new MlsRoomRefused('compromised-removal')
    for (const intent of prompt.approval.rooms) if (intent.session === session) {
      if (room.keeper !== persona || prompt.request.keeper !== persona) throw new InvalidPersonaRecord('Keeper send hold no longer matches its room')
      // Lapse evidence is durable, but terminal completion is gated until
      // affected-device grant installation can be held across its witness.
      if (prompt.state === 'approved' && prompt.grantOutcomes?.some(item => item.outcome === 'no-live')) throw new MlsRoomRefused('compromised-removal')
      if (intent.pendingAdd) {
        const candidate = room.pendingAdds?.find(candidate => JSON.stringify((({ readback: _readback, carrier: _carrier, ...stable }) => stable)(candidate)) === JSON.stringify(intent.pendingAdd))
        const record = journal.removals.find(item => item.operation === (intent.priorRemoval?.operation ?? intent.operation))
        if (!candidate?.readback || !record) throw new MlsRoomRefused('compromised-removal')
        if (intent.priorRemoval) {
          verifyMlsPriorAddRemoval(wasm, intent.priorRemoval, candidate, session, record, prompt.approval.approvedAt)
          continue
        }
        if (record.session !== session || record.kind !== 'device' || record.target !== intent.member.leafId || !record.compromised || record.request) throw new InvalidPersonaRecord('Pending Add mutation hold removal binding differs')
        const removal = decodeRemoval(wasm, record, { keeper: room.keeper, persona })
        try {
          const expected = prompt.approval.grants.filter(grant => grant.node === intent.member.homeBox).map(grant => ({ node: grant.node, grant: grant.reference, keeper: true }))
          if (JSON.stringify(removal.grants().map(item => grantKey(item.grant))) !== JSON.stringify(expected)) throw new InvalidPersonaRecord('Pending Add mutation hold grant binding differs')
          if (removal.mls() !== 'Committed') throw new MlsRoomRefused('compromised-removal')
        } finally { removal.free() }
      }
      if (memberStatuses(active).some(member => member.device === prompt.request.device)) throw new MlsRoomRefused('compromised-removal')
    }
  }
  for (const record of journal.removals) if (record.session === session && record.compromised) {
    const removal = decodeRemoval(wasm, record, { keeper: room.keeper, persona })
    try { if (removal.mls() !== 'Committed') throw new MlsRoomRefused('compromised-removal') }
    finally { removal.free() }
  }
}

/** Development-only room operations. This is not a box driver: authenticated
 * private invitation admission and normal delivery remain explicit actions.
 * No constructor loads WASM, opens storage or connects to the network. */
type MlsRoomOperationScope = {
    host: BrowserMlsSessionHost<Session>; wasm: Awaited<ReturnType<typeof loadMlsEngine>>;
    platform: InstanceType<Awaited<ReturnType<typeof loadMlsEngine>>['Platform']>;
    revoked: Uint8Array[]; binding: { credential: any; expiresAt?: bigint }; device: string; credentialId: string; credentialExpiresAt: number;
    ctx: VaultContext; current: () => boolean; hostContext: MlsSessionContext; rz: string;
  }

// Older preview modules silently ignore an extra JS argument. Refuse to
// proceed with known tombstones unless the verified pin has the new ABI.
function requirePolicySupport(revoked: Uint8Array[]) {
  if (revoked.length && ((adminInvitationPreviewEnabled() && !adminUsesVaultPolicy()) || invitationPreviewEnabled())) {
    throw new MlsRoomRefused('experimental-disabled')
  }
}

export class BrowserMlsRoomOperations {
  #epoch = 0
  #cancel = new Set<() => void>()
  constructor(private readonly coordinator: BrowserPersonaCoordinator, private readonly vault: CoordinatedMlsVault,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000)) {}
  invalidate(): void { this.#epoch++; for (const cancel of this.#cancel) cancel() }

  /** Issue only from an actual selected-profile member. Signer consent and
   * engine completion are separate; export reopens only after snapshot ACK. */
  async issueInvitation(context: MlsRoomContext, id: string, target: { persona: string; device: string; rendezvous: string; leafHome: string; expiresAt: number }, consent: InvitationConsentPrompt): Promise<MlsRoomResult<{ session: string; invitationId: string; authorization: Uint8Array }>> {
    context = { ...context, sessionId: id }
    target = { ...target }
    if (![target.persona, target.device, target.rendezvous, target.leafHome].every(hex) || !Number.isSafeInteger(target.expiresAt)) return { state: 'refused', reason: 'malformed' }
    let invitationId = ''
    const made = await this.#using<MlsRoomEffect>(context, async scope => {
      let pending: any, typed!: InvitationSignRequest, signed: unknown, signatureReturned = false
      try {
        return await scope.host.signedStep(scope.hostContext, id,
          s => {
            if (typeof (s as any).profile !== 'function' || (s as any).profile() !== 'Invitation1') throw new MlsRoomRefused('wrong-profile')
            pending = (s as any).prepareInvitation(BigInt(this.now()), { persona: hexToBytes(target.persona), device: hexToBytes(target.device), rendezvous: hexToBytes(target.rendezvous), leafHome: hexToBytes(target.leafHome), returnRoute: { type: 'PrivateOob' }, expiresAt: BigInt(target.expiresAt) })
            const ask = pending.request(); invitationId = bytesToHex(ask.context.invitationId)
            return ask
          },
          async (ask: any) => {
            typed = { ...request(ask), method: INVITATION_SIGN_METHOD, session: id }
            signed = checked(await this.vault.signInvitationV1(scope.ctx, typed, consent)); signatureReturned = true; return signed
          },
          (s, ask: any, answer) => {
            const reply = checked(this.vault.acceptInvitationReply(typed, answer))
            if (reply.device !== scope.device) throw new StaleMlsOperation()
            return effect(s, (s as any).completeInvitation(BigInt(this.now()), pending, ask.operation, hexToBytes(reply.signature)))
          }, this.#edits(scope.ctx, scope, id, async (room, tx) => {
            if (!room.invitation) throw new MlsRoomRefused('wrong-profile')
            if (signatureReturned) checked(await this.vault.checkInvitationReply(tx, scope.ctx, typed, signed))
          }, room => {
            const issued = room.invitation!.issued ??= []
            if (!issued.includes(invitationId)) issued.push(invitationId)
          }), this.now)
      } finally { pending?.free() }
    }, target.expiresAt)
    if (made.state !== 'active') return made
    wipe(made.value)
    return this.exportInvitation(context, id, invitationId)
  }
  exportInvitation(context: MlsRoomContext, id: string, invitationId?: string): Promise<MlsRoomResult<{ session: string; invitationId: string; authorization: Uint8Array }>> {
    context = { ...context, sessionId: id }
    return this.#using(context, scope => {
      let selected = invitationId
      return scope.host.step(scope.hostContext, id, s => {
        if (!selected || !hex(selected)) throw new MlsRoomRefused('invitation-absent')
        const authorization = (s as any).issuedInvitation(hexToBytes(selected), BigInt(this.now()))
        const inspected = (scope.wasm as any).inspectInvitation(BigInt(this.now()), authorization)
        return { snapshot: null, value: { session: id, invitationId: selected, authorization, expiresAt: Number(inspected.context.expiresAt) } }
      }, this.#edits(scope.ctx, scope, id, room => {
        const issued = room.invitation?.issued ?? []
        selected ??= issued.at(-1)
        if (!selected || !issued.includes(selected)) throw new MlsRoomRefused('invitation-absent')
      }))
    })
  }

  /** An independent trusted-contact pin is required before any KeyPackage or
   * ECDH preparation. The protected context association and complete response
   * share the exact same persona snapshot transaction. Retry reopens it. */
  async acceptInvitation(context: MlsRoomContext, options: { name: string; homeBox: string; expectedInviterPersona: string; authorization: Uint8Array }, custody: MlsRendezvousCustody, consent: ConsentPrompt): Promise<MlsRoomResult<{ session: string; response: any }>> {
    context = { ...context, experimentalInvitation: true }
    const auth = options.authorization.slice()
    try {
      if (!invitationPreviewEnabled() || !hex(options.expectedInviterPersona) || !hex(options.homeBox) || !options.name || options.name.length > 120) return { state: 'refused', reason: 'malformed' }
      const wasm = await loadInvitationEngine(), inspected = (wasm as any).inspectInvitation(BigInt(this.now()), auth)
      const c = readInvitationContext(inspected.contextBytes), commitment = bytesToHex(invitationContextCommitment(inspected.contextBytes))
      if (c.inviterPersona !== options.expectedInviterPersona || c.joinerPersona !== context.vault.persona || c.joinerRz !== context.rendezvousKey || c.joinerHome !== options.homeBox || c.returnRoute.type !== 'PrivateOob' || c.groupHome !== options.homeBox) return { state: 'refused', reason: 'wrong-invitation-context' }
      const found = await this.coordinator.transact(context.vault.persona, async tx => {
        for (const id of await mlsRoomIds(tx)) if ((await readMlsRoom(tx, id)).invitation?.context === commitment) return id
        return null
      }, () => context.current() && custody.current() && this.vault.current(context.vault))
      if (found.state !== 'active') return found
      if (found.value) return this.invitationResponse(context, found.value)
      const result = await this.#using<MlsRoomEffect>(context, async scope => {
        if (scope.device !== c.joinerDevice) throw new MlsRoomRefused('wrong-invitation-device')
        const pending = (wasm.Session as any).prepareInvitationCapability(scope.platform, BigInt(this.now()), { ...scope.binding, homeBox: hexToBytes(options.homeBox), expiresAt: BigInt(c.expiresAt) }, auth, hexToBytes(options.expectedInviterPersona))
        let disposed = false, timer: ReturnType<typeof setTimeout> | undefined
        const cancel = () => { if (!disposed) { disposed = true; pending.free() } }
        this.#cancel.add(cancel)
        try {
          const ask = pending.signRequest(), dh = pending.ecdhRequest(), typed = request(ask)
          const ecdh = { v: 1 as const, operation: bytesToHex(dh.operation), peer_rz: bytesToHex(dh.peerRz), expires_at: Number(dh.expiresAt) }
          if (ecdh.peer_rz !== c.inviterRz || ecdh.operation !== typed.operation || ecdh.expires_at !== typed.expires_at) throw new MlsRoomRefused('malformed')
          const live = () => !disposed && scope.current() && custody.current() && this.now() <= typed.expires_at
          const budget = typed.expires_at - this.now()
          if (!Number.isSafeInteger(budget) || budget < 0 || budget > 600) throw new StaleMlsOperation()
          timer = setTimeout(cancel, (budget + 1) * 1000)
          const sharedAnswer = custody.derive(ecdh), signed = checked(await this.vault.signLeafBindingV1(scope.ctx, typed, consent))
          if (!live()) throw new StaleMlsOperation()
          return await scope.host.create({ ...scope.hostContext, current: live }, () => {
            const reply = checked(this.vault.acceptSignReply(typed, signed)), shared = custody.accept(ecdh, sharedAnswer)
            try {
              const made = pending.complete(BigInt(this.now()), ask.operation, hexToBytes(reply.signature), shared)
              return { session: made.session, step: effect(made.session, made.step) }
            } finally { shared.fill(0) }
          }, {
            validate: async tx => {
              checked(await this.vault.checkRoomDevice(tx, scope.ctx, scope.device, scope.credentialId, options.homeBox))
              for (const id of await mlsRoomIds(tx)) if ((await readMlsRoom(tx, id)).invitation?.context === commitment) throw new MlsRoomRefused('invitation-already-adopted')
            },
            persist: async (tx, session) => {
              const anchor = invitationAnchor(undefined, true); if (!anchor) throw new MlsRoomRefused('local-state-loss')
              await createMlsRoom(tx, { version: 1, session: bytesToHex(session.id()), generation: String(session.generation()), name: options.name,
                invitation: { groupId: c.groupId, groupInstallation: c.groupInstallation, hostInstallation: tx.installation, localAnchor: anchor, context: commitment },
                binding: { device: scope.device, credentialId: scope.credentialId, rendezvousKey: scope.rz, homeBox: options.homeBox, installation: null }, history: [],
                join: { operation: commitment, adderRz: c.inviterRz, introductionBox: c.groupHome, counter: '0', expiresAt: c.expiresAt } })
            },
          })
        } finally { if (timer !== undefined) clearTimeout(timer); this.#cancel.delete(cancel); cancel() }
      }, c.expiresAt)
      if (result.state !== 'active') return result
      const id = result.value.session; wipe(result.value)
      return this.invitationResponse(context, id)
    } finally { auth.fill(0) }
  }
  invitationResponse(context: MlsRoomContext, id: string): Promise<MlsRoomResult<{ session: string; response: any }>> {
    context = { ...context, sessionId: id }
    return this.#using(context, scope => {
      let expiresAt = 0
      return scope.host.step(scope.hostContext, id, s => ({ snapshot: null,
        value: { session: id, response: (s as any).invitationResponse(BigInt(this.now())), expiresAt } }), this.#edits(scope.ctx, scope, id, room => {
          if (!room.invitation?.context || !room.join) throw new MlsRoomRefused('wrong-profile')
          expiresAt = room.join.expiresAt
        }))
    })
  }

  /** Record the exact response durably before the separately invoked keeper
   * registration/Add action. The same open path rejects conflicting bytes. */
  async invitationResponseAction(context: MlsRoomContext, id: string, authorization: Uint8Array, envelope: Uint8Array, custody: MlsRendezvousCustody,
    action: { type: 'record' } | { type: 'registration-request' } | { type: 'add'; receipt: Uint8Array }): Promise<MlsAddResult> {
    context = { ...context, sessionId: id }
    const auth = authorization.slice(), response = envelope.slice()
    let capability: Capability | undefined, intro: any, pending: any, platform: any
    try {
      const wasm = await loadInvitationEngine(), inspected = (wasm as any).inspectInvitation(BigInt(this.now()), auth)
      const c = readInvitationContext(inspected.contextBytes)
      if (c.inviterPersona !== context.vault.persona || c.inviterRz !== context.rendezvousKey || c.returnRoute.type !== 'PrivateOob') return { state: 'refused', reason: 'wrong-invitation-context' }
      platform = await this.#invitationPlatform(context)
      pending = (wasm as any).prepareInvitationIntroduction(platform, BigInt(this.now()), auth)
      const ask = pending.request(), typed = { v: 1 as const, operation: bytesToHex(ask.operation), peer_rz: bytesToHex(ask.peerRz), expires_at: Number(ask.expiresAt) }
      const answer = custody.derive(typed), shared = custody.accept(typed, answer)
      try { intro = pending.complete(BigInt(this.now()), ask.operation, shared) } finally { shared.fill(0) }
      capability = intro.openInvitationCapability(BigInt(this.now()), response)
      if (action.type === 'record') {
        return await this.#using(context, scope => scope.host.step(scope.hostContext, id, s => effect(s, (s as any).recordInvitationResponse(BigInt(this.now()), capability)),
          this.#edits(scope.ctx, scope, id, room => { if (!room.invitation || room.invitation.groupId !== c.groupId) throw new MlsRoomRefused('wrong-profile') })))
      }
      const accepted = await this.#using(context, scope => scope.host.step(scope.hostContext, id, s => {
        const checked = (s as any).recordInvitationResponse(BigInt(this.now()), capability)
        if (checked.snapshot) { checked.snapshot.plaintext.fill(0); throw new MlsRoomRefused('response-must-be-recorded-first') }
        return effect(s, checked)
      }, this.#edits(scope.ctx, scope, id, room => { if (!room.invitation || room.invitation.groupId !== c.groupId) throw new MlsRoomRefused('wrong-profile') })))
      if (accepted.state !== 'active') return accepted
      wipe(accepted.value)
      if (action.type === 'registration-request') {
        const info = capability!.info()
        if (bytesToHex(info.homeBox) !== c.joinerHome || c.groupHome !== c.joinerHome) throw new MlsRoomRefused('different-home-demo-held')
        return await this.#using(context, scope => scope.host.step(scope.hostContext, id, s => effect(s, { snapshot: null, events: [], outbound: [] }, {
          registrationRequest: invitationRegistrationRequest({ node: c.joinerHome, installation: c.groupInstallation, packageId: bytesToHex(info.packageId), welcomeMailbox: bytesToHex(info.welcomeMailbox), expiresAt: Number(info.expiresAt) }), expiresAt: c.expiresAt,
        }), this.#edits(scope.ctx, scope, id, room => { if (!room.invitation || room.invitation.groupId !== c.groupId) throw new MlsRoomRefused('wrong-profile') })))
      }
      const owned = capability!; capability = undefined
      return await this.addCapabilities(context, id, [owned], undefined, this.now(), action.receipt)
    } finally { capability?.free(); intro?.free(); pending?.free(); platform?.free(); auth.fill(0); response.fill(0) }
  }
  async #invitationPlatform(context: MlsRoomContext): Promise<any> {
    const identity = checked(await this.vault.credential(context.vault)), wasm = await loadInvitationEngine()
    return new wasm.Platform(hexToBytes(identity.device.device), hexToBytes(context.rendezvousKey), { fill: (n: number) => crypto.getRandomValues(new Uint8Array(n)) })
  }

  /** Explicit all-current-members/1 control. Creator is an ordinary target.
   * This only changes MLS membership and creates no storage revocation duty. */
  removeInvitationMember(context: MlsRoomContext, id: string, leafId: string): Promise<MlsRoomResult<MlsRoomEffect>> {
    context = { ...context, sessionId: id }
    if (!hex(leafId)) return Promise.resolve({ state: 'refused', reason: 'malformed' })
    return this.#using(context, scope => scope.host.step(scope.hostContext, id, s => {
      if (typeof (s as any).profile !== 'function' || (s as any).profile() !== 'Invitation1' || !memberStatuses(s).some(member => member.leafId === leafId && !member.pending)) throw new MlsRoomRefused('not-current-member')
      return effect(s, s.remove(BigInt(this.now()), [hexToBytes(leafId)]))
    }, this.#edits(scope.ctx, scope, id, async (room, tx, session) => {
      if (!room.invitation) throw new MlsRoomRefused('wrong-profile')
      await assertMembershipMutationAllowed(tx, scope.wasm, id, room, scope.ctx.persona, session)
    })))
  }

  async issueAdminInvitation(context: MlsRoomContext, id: string, target: { persona: string; device: string; rendezvous: string; leafHome: string; expiresAt: number }, consent: AdminInvitationConsentPrompt): Promise<MlsRoomResult<{ session: string; invitationId: string; authorization: Uint8Array }>> {
    context = { ...context, sessionId: id }
    target = { ...target }
    if (![target.persona, target.device, target.rendezvous, target.leafHome].every(hex) || !Number.isSafeInteger(target.expiresAt)) return { state: 'refused', reason: 'malformed' }
    let invitationId = ''
    const made = await this.#using<MlsRoomEffect>(context, async scope => {
      let pending: PendingAdminInvitation | undefined, typed!: AdminInvitationSignRequest, signed: unknown, signatureReturned = false
      try {
        return await scope.host.signedStep(scope.hostContext, id,
          s => {
            if (typeof (s as unknown as AdminSession).profile !== 'function' || (s as unknown as AdminSession).profile() !== 'InvitationAdmins2') throw new MlsRoomRefused('wrong-profile')
            pending = (s as unknown as AdminSession).prepareAdminInvitation(BigInt(this.now()), { persona: hexToBytes(target.persona), device: hexToBytes(target.device), rendezvous: hexToBytes(target.rendezvous), leafHome: hexToBytes(target.leafHome), returnRoute: { type: 'PrivateOob' }, expiresAt: BigInt(target.expiresAt) })
            const ask = pending.request(); invitationId = bytesToHex(ask.context.invitationId)
            return ask
          },
          async (ask: VmlsAdminInvitationSignRequestV2) => {
            typed = { ...request(ask), method: ADMIN_INVITATION_SIGN_METHOD, session: id }
            signed = checked(await this.vault.signAdminInvitationV2(scope.ctx, typed, consent)); signatureReturned = true; return signed
          },
          (s, ask: VmlsAdminInvitationSignRequestV2, answer) => {
            const reply = checked(this.vault.acceptAdminInvitationReply(typed, answer))
            if (reply.device !== scope.device) throw new StaleMlsOperation()
            return effect(s, (s as unknown as AdminSession).completeAdminInvitation(BigInt(this.now()), pending!, ask.operation, hexToBytes(reply.signature)))
          }, this.#edits(scope.ctx, scope, id, async (room, tx) => {
            if (room.profile !== 'InvitationAdmins2' || !room.invitation) throw new MlsRoomRefused('wrong-profile')
            if (signatureReturned) checked(await this.vault.checkAdminInvitationReply(tx, scope.ctx, typed, signed))
          }, room => {
            const issued = room.invitation!.issued ??= []
            if (!issued.includes(invitationId)) issued.push(invitationId)
          }), this.now)
      } finally { pending?.free() }
    }, target.expiresAt)
    if (made.state !== 'active') return made
    wipe(made.value)
    return this.exportAdminInvitation(context, id, invitationId)
  }
  exportAdminInvitation(context: MlsRoomContext, id: string, invitationId?: string): Promise<MlsRoomResult<{ session: string; invitationId: string; authorization: Uint8Array }>> {
    context = { ...context, sessionId: id }
    return this.#using(context, scope => {
      let selected = invitationId
      return scope.host.step(scope.hostContext, id, s => {
        if (!selected || !hex(selected)) throw new MlsRoomRefused('invitation-absent')
        const authorization = (s as unknown as AdminSession).issuedInvitation(hexToBytes(selected), BigInt(this.now()))
        const inspected = scope.wasm.inspectAdminInvitation(BigInt(this.now()), authorization, scope.revoked)
        return { snapshot: null, value: { session: id, invitationId: selected, authorization, expiresAt: Number(inspected.context.expiresAt),
          ...(admin2ProductSelected() ? { signedContext: readAdminInvitationContext(inspected.contextBytes) } : {}) } }
      }, this.#edits(scope.ctx, scope, id, room => {
        const issued = room.invitation?.issued ?? []
        selected ??= issued.at(-1)
        if (!selected || !issued.includes(selected)) throw new MlsRoomRefused('invitation-absent')
        // E4: a rejected invitation is abandoned and never exported again.
        if (safetyWordsState(room, selected) === 'rejected') throw new MlsRoomRefused('safety-words-rejected')
      }))
    })
  }

  /** An independent trusted-contact pin is required before any KeyPackage or
   * ECDH preparation. The protected context association and complete response
   * share the exact same persona snapshot transaction. Retry reopens it. */
  async acceptAdminInvitation(context: MlsRoomContext, options: { name: string; homeBox: string; expectedInviterPersona: string; authorization: Uint8Array }, custody: MlsRendezvousCustody, consent: ConsentPrompt): Promise<MlsRoomResult<{ session: string; response: any }>> {
    context = { ...context, experimentalAdminInvitation: true }
    const auth = options.authorization.slice()
    try {
      if (!adminInvitationPreviewEnabled() || !hex(options.expectedInviterPersona) || !hex(options.homeBox) || !options.name || options.name.length > 120) return { state: 'refused', reason: 'malformed' }
      const identity = checked(await this.vault.engineCredential(context.vault))
      requirePolicySupport(identity.revoked)
      const wasm = await loadAdminInvitationEngine()
      const inspected = (wasm as unknown as typeof VaultWasm).inspectAdminInvitation(BigInt(this.now()), auth, identity.revoked)
      const c = readAdminInvitationContext(inspected.contextBytes), commitment = bytesToHex(adminInvitationContextCommitment(inspected.contextBytes))
      if (c.inviterPersona !== options.expectedInviterPersona || c.joinerPersona !== context.vault.persona || c.joinerRz !== context.rendezvousKey || c.joinerHome !== options.homeBox || c.returnRoute.type !== 'PrivateOob' || c.groupHome !== options.homeBox) return { state: 'refused', reason: 'wrong-invitation-context' }
      const found = await this.coordinator.transact(context.vault.persona, async tx => {
        for (const id of await mlsRoomIds(tx)) if ((await readMlsRoom(tx, id)).invitation?.context === commitment) return id
        return null
      }, () => context.current() && custody.current() && this.vault.current(context.vault))
      if (found.state !== 'active') return found
      if (found.value) return this.adminInvitationResponse(context, found.value)
      const result = await this.#using<MlsRoomEffect>(context, async scope => {
        if (scope.device !== c.joinerDevice) throw new MlsRoomRefused('wrong-invitation-device')
        const pending = wasm.Session.prepareAdminInvitationCapability(scope.platform as unknown as AdminPlatform, BigInt(this.now()), { ...scope.binding, homeBox: hexToBytes(options.homeBox), expiresAt: BigInt(c.expiresAt) }, auth, hexToBytes(options.expectedInviterPersona))
        let disposed = false, timer: ReturnType<typeof setTimeout> | undefined
        const cancel = () => { if (!disposed) { disposed = true; pending.free() } }
        this.#cancel.add(cancel)
        try {
          const ask = pending.signRequest(), dh = pending.ecdhRequest(), typed = request(ask)
          const ecdh = { v: 1 as const, operation: bytesToHex(dh.operation), peer_rz: bytesToHex(dh.peerRz), expires_at: Number(dh.expiresAt) }
          if (ecdh.peer_rz !== c.inviterRz || ecdh.operation !== typed.operation || ecdh.expires_at !== typed.expires_at) throw new MlsRoomRefused('malformed')
          const live = () => !disposed && scope.current() && custody.current() && this.now() <= typed.expires_at
          const budget = typed.expires_at - this.now()
          if (!Number.isSafeInteger(budget) || budget < 0 || budget > 600) throw new StaleMlsOperation()
          timer = setTimeout(cancel, (budget + 1) * 1000)
          const sharedAnswer = custody.derive(ecdh), signed = checked(await this.vault.signLeafBindingV1(scope.ctx, typed, consent))
          if (!live()) throw new StaleMlsOperation()
          return await scope.host.create({ ...scope.hostContext, current: live }, () => {
            const reply = checked(this.vault.acceptSignReply(typed, signed)), shared = custody.accept(ecdh, sharedAnswer)
            try {
              const made = pending.complete(BigInt(this.now()), ask.operation, hexToBytes(reply.signature), shared)
              return { session: made.session as unknown as Session, step: effect(made.session as unknown as Session, made.step) }
            } finally { shared.fill(0) }
          }, {
            validate: async tx => {
              checked(await this.vault.checkRoomDevice(tx, scope.ctx, scope.device, scope.credentialId, options.homeBox))
              for (const id of await mlsRoomIds(tx)) if ((await readMlsRoom(tx, id)).invitation?.context === commitment) throw new MlsRoomRefused('invitation-already-adopted')
            },
            persist: async (tx, session) => {
              const anchor = invitationAnchor(undefined, true); if (!anchor) throw new MlsRoomRefused('local-state-loss')
              await createMlsRoom(tx, { version: 1, session: bytesToHex(session.id()), generation: String(session.generation()), name: options.name,
                profile: 'InvitationAdmins2', invitation: { adminSetCommitment: c.adminSetCommitment, groupId: c.groupId, groupInstallation: c.groupInstallation, hostInstallation: tx.installation, localAnchor: anchor, context: commitment },
                binding: { device: scope.device, credentialId: scope.credentialId, rendezvousKey: scope.rz, homeBox: options.homeBox, installation: null }, history: [],
                join: { operation: commitment, adderRz: c.inviterRz, introductionBox: c.groupHome, counter: '0', expiresAt: c.expiresAt } })
            },
          })
        } finally { if (timer !== undefined) clearTimeout(timer); this.#cancel.delete(cancel); cancel() }
      }, c.expiresAt)
      if (result.state !== 'active') return result
      const id = result.value.session; wipe(result.value)
      return this.adminInvitationResponse(context, id)
    } finally { auth.fill(0) }
  }
  adminInvitationResponse(context: MlsRoomContext, id: string): Promise<MlsRoomResult<{ session: string; response: any }>> {
    context = { ...context, sessionId: id }
    return this.#using(context, scope => {
      let expiresAt = 0
      return scope.host.step(scope.hostContext, id, s => ({ snapshot: null,
        value: { session: id, response: (s as unknown as AdminSession).invitationResponse(BigInt(this.now())), expiresAt } }), this.#edits(scope.ctx, scope, id, room => {
          if (room.profile !== 'InvitationAdmins2' || !room.invitation?.context || !room.join) throw new MlsRoomRefused('wrong-profile')
          expiresAt = room.join.expiresAt
        }))
    })
  }

  /** Record the exact response durably before the separately invoked keeper
   * registration/Add action. The same open path rejects conflicting bytes. */
  async adminInvitationResponseAction(context: MlsRoomContext, id: string, authorization: Uint8Array, envelope: Uint8Array, custody: MlsRendezvousCustody,
    action: { type: 'record' } | { type: 'registration-request' } | { type: 'add'; receipt: Uint8Array }): Promise<MlsAddResult> {
    context = { ...context, sessionId: id }
    const auth = authorization.slice(), response = envelope.slice()
    let capability: AdminCapability | undefined, intro: AdminIntroduction | undefined, pending: PendingAdminIntroduction | undefined, platform: AdminPlatform | undefined
    try {
      const identity = checked(await this.vault.engineCredential(context.vault))
      requirePolicySupport(identity.revoked)
      const wasm = await loadAdminInvitationEngine()
      const inspected = (wasm as unknown as typeof VaultWasm).inspectAdminInvitation(BigInt(this.now()), auth, identity.revoked)
      const c = readAdminInvitationContext(inspected.contextBytes)
      if (c.inviterPersona !== context.vault.persona || c.inviterRz !== context.rendezvousKey || c.returnRoute.type !== 'PrivateOob') return { state: 'refused', reason: 'wrong-invitation-context' }
      platform = new (wasm as unknown as typeof VaultWasm).Platform(hexToBytes(identity.device.device),
        hexToBytes(context.rendezvousKey), { fill: n => crypto.getRandomValues(new Uint8Array(n)) }, identity.revoked) as unknown as AdminPlatform
      pending = wasm.prepareAdminInvitationIntroduction(platform, BigInt(this.now()), auth)
      const ask = pending.request(), typed = { v: 1 as const, operation: bytesToHex(ask.operation), peer_rz: bytesToHex(ask.peerRz), expires_at: Number(ask.expiresAt) }
      const answer = custody.derive(typed), shared = custody.accept(typed, answer)
      const currentPlatform = platform as unknown as VaultWasm.Platform
      try {
        intro = adminUsesVaultPolicy()
          ? (pending as unknown as VaultWasm.PendingAdminIntroduction).complete(currentPlatform, BigInt(this.now()), ask.operation, shared) as unknown as AdminIntroduction
          : pending.complete(BigInt(this.now()), ask.operation, shared)
      } finally { shared.fill(0) }
      capability = adminUsesVaultPolicy()
        ? (intro as unknown as VaultWasm.AdminIntroduction).openAdminInvitationCapability(currentPlatform, BigInt(this.now()), response) as unknown as AdminCapability
        : intro.openAdminInvitationCapability(BigInt(this.now()), response)
      if (action.type === 'record') {
        const recorded: MlsAddResult = await this.#using<MlsRoomEffect>(context, scope => scope.host.step(scope.hostContext, id, s => effect(s, (s as unknown as AdminSession).recordInvitationResponse(BigInt(this.now()), capability as unknown as Capability)),
          this.#edits(scope.ctx, scope, id, room => { if (room.profile !== 'InvitationAdmins2' || !room.invitation || room.invitation.groupId !== c.groupId) throw new MlsRoomRefused('wrong-profile') })))
        // E4: the inviter may derive the words only once the reply is recorded.
        if (recorded.state === 'active') rememberRecordedReply(context.vault.persona, id, c.invitationId)
        return recorded
      }
      const accepted = await this.#using(context, scope => scope.host.step(scope.hostContext, id, s => {
        const checked = (s as unknown as AdminSession).recordInvitationResponse(BigInt(this.now()), capability as unknown as Capability)
        if (checked.snapshot) { checked.snapshot.plaintext.fill(0); throw new MlsRoomRefused('response-must-be-recorded-first') }
        return effect(s, checked)
      }, this.#edits(scope.ctx, scope, id, room => {
        if (room.profile !== 'InvitationAdmins2' || !room.invitation || room.invitation.groupId !== c.groupId) throw new MlsRoomRefused('wrong-profile')
        // E4: no package registration and no Add until the inviter confirms the words.
        requireSafetyWords(room, c.invitationId, derivedSafetyWords(context.vault.persona, id, c.invitationId))
      })))
      if (accepted.state !== 'active') return accepted
      wipe(accepted.value)
      if (action.type === 'registration-request') {
        const info = capability!.info()
        if (bytesToHex(info.homeBox) !== c.joinerHome || c.groupHome !== c.joinerHome) throw new MlsRoomRefused('different-home-demo-held')
        return await this.#using(context, scope => scope.host.step(scope.hostContext, id, s => effect(s, { snapshot: null, events: [], outbound: [] }, {
          registrationRequest: invitationRegistrationRequest({ node: c.joinerHome, installation: c.groupInstallation, packageId: bytesToHex(info.packageId), welcomeMailbox: bytesToHex(info.welcomeMailbox), expiresAt: Number(info.expiresAt) }), expiresAt: c.expiresAt,
        }), this.#edits(scope.ctx, scope, id, room => { if (room.profile !== 'InvitationAdmins2' || !room.invitation || room.invitation.groupId !== c.groupId) throw new MlsRoomRefused('wrong-profile') })))
      }
      const owned = capability!; capability = undefined
      return await this.addCapabilities(context, id, [owned as unknown as Capability], undefined, this.now(), action.receipt)
    } finally { capability?.free(); intro?.free(); pending?.free(); platform?.free(); auth.fill(0); response.fill(0) }
  }
  /** Exact applied admin leaf authority; node keeper rights remain separate. */
  removeAdminInvitationMember(context: MlsRoomContext, id: string, leafId: string): Promise<MlsRoomResult<MlsRoomEffect>> {
    context = { ...context, sessionId: id }
    if (!hex(leafId)) return Promise.resolve({ state: 'refused', reason: 'malformed' })
    return this.#using(context, scope => scope.host.step(scope.hostContext, id, s => {
      if (typeof (s as unknown as AdminSession).profile !== 'function' || (s as unknown as AdminSession).profile() !== 'InvitationAdmins2' || !memberStatuses(s).some(member => member.leafId === leafId && !member.pending)) throw new MlsRoomRefused('not-current-member')
      const roles = currentAdminRoles(s as unknown as AdminSession)
      if (!roles.ownIsAdmin) throw new MlsRoomRefused('admin-required')
      if (roles.adminLeafIds.length === 1 && roles.adminLeafIds[0] === leafId) throw new MlsRoomRefused('last-admin')
      return effect(s, s.remove(BigInt(this.now()), [hexToBytes(leafId)]))
    }, this.#edits(scope.ctx, scope, id, async (room, tx, session) => {
      if (room.profile !== 'InvitationAdmins2' || !room.invitation) throw new MlsRoomRefused('wrong-profile')
      await assertMembershipMutationAllowed(tx, scope.wasm, id, room, scope.ctx.persona, session)
    })))
  }

  changeAdminRole(context: MlsRoomContext, id: string, leafId: string, makeAdmin: boolean, expectedCommitment: string): Promise<MlsRoomResult<MlsRoomEffect>> {
    context = { ...context, sessionId: id }
    if (!hex(leafId) || !hex(expectedCommitment) || typeof makeAdmin !== 'boolean') return Promise.resolve({ state: 'refused', reason: 'malformed' })
    return this.#using(context, scope => scope.host.step(scope.hostContext, id, session => {
      const roles = currentAdminRoles(session as unknown as AdminSession)
      const leaves = changedAdminLeaves(roles, memberStatuses(session), leafId, makeAdmin, expectedCommitment)
      return effect(session, (session as unknown as AdminSession).setAdminRolesV1(BigInt(this.now()), hexToBytes(expectedCommitment), leaves.map(hexToBytes)))
    }, this.#edits(scope.ctx, scope, id, async (room, tx, session) => {
      if (room.profile !== 'InvitationAdmins2') throw new MlsRoomRefused('wrong-profile')
      await assertMembershipMutationAllowed(tx, scope.wasm, id, room, scope.ctx.persona, session)
    })))
  }

  /** Single-box join ceremony: homeBox is the expected group's box and this
   * leaf's box; introductionBox is explicitly resolved by the invitation.
   * Only an active result releases Introduction bytes. Retry an uncertain
   * adoption by discovering/reopening its saved session, never by rejoining. */
  async join(context: MlsRoomContext, options: MlsJoinOptions, source: RendezvousVault, consent: ConsentPrompt): Promise<MlsRoomResult<MlsRoomEffect>> {
    if (admin2ProductSelected()) return { state: 'refused', reason: 'wrong-profile' }
    options = { ...options, rendezvous: { ...options.rendezvous } }
    const ctx = Object.freeze({ ...context.vault }), rz = context.rendezvousKey, epoch = this.#epoch, valid = context.current.bind(context)
    const current = () => epoch === this.#epoch && valid() && this.vault.current(ctx)
    let ownedResult: MlsRoomResult<MlsRoomEffect> | undefined, released = false
    let credentialExpiresAt = 0, deadline = 0
    try {
      if (!hex(options.operation) || options.rendezvous.identity !== ctx.persona || options.rendezvous.rendezvousPubkey !== rz || typeof options.expectedGroupId !== 'string' || !hex(options.expectedGroupId) || !hex(options.homeBox) || !hex(options.introductionBox) || !hex(options.adderRz) || !hex(options.keeper) ||
        typeof options.counter !== 'bigint' || options.counter < 0n || options.counter > 0x7fffffffffffffffn || !Number.isSafeInteger(options.expiresAt) || typeof options.name !== 'string' || options.name.length < 1 || options.name.length > 120) throw new MlsRoomRefused('malformed')
      let releaseCurrent = () => false
      const result = await withMlsRendezvous(source, options.rendezvous, this.now, current, async custody => {
        releaseCurrent = custody.releaseCurrent
        return ownedResult = await this.#using<MlsRoomEffect>({ vault: ctx, rendezvousKey: rz, current: custody.current }, async scope => {
          credentialExpiresAt = scope.credentialExpiresAt
          const { host, wasm, platform, device, credentialId, hostContext } = scope
          const pending = wasm.Session.prepareCapability(platform, BigInt(this.now()), {
            binding: { ...scope.binding, homeBox: hexToBytes(options.homeBox), expiresAt: BigInt(options.expiresAt) },
            expectedGroupId: hexToBytes(options.expectedGroupId), expiresAt: BigInt(options.expiresAt), adderRz: hexToBytes(options.adderRz), counter: options.counter,
          })
          let disposed = false, wake!: () => void, timer: ReturnType<typeof setTimeout> | undefined, poll: ReturnType<typeof setInterval> | undefined
          let cleanupFailure: { error: unknown } | undefined, held: HostedMlsResult<MlsRoomEffect> | undefined
          const cancelled = new Promise<undefined>(resolve => { wake = () => resolve(undefined) })
          const cancel = () => {
            if (disposed) return
            disposed = true
            try { pending.free() } catch (error) { cleanupFailure ??= { error } } finally { wake() }
          }
          this.#cancel.add(cancel)
          try {
            const ask: VmlsSignRequest = pending.signRequest(), dh: VmlsEcdhRequest = pending.ecdhRequest(), typed = request(ask)
            deadline = typed.expires_at
            const ecdh = Object.freeze({ v: 1 as const, operation: bytesToHex(dh.operation), peer_rz: bytesToHex(dh.peerRz), expires_at: Number(dh.expiresAt) })
            if (ecdh.operation !== typed.operation || ecdh.expires_at !== typed.expires_at || ecdh.peer_rz !== options.adderRz) throw new MlsRoomRefused('malformed')
            const live = () => !disposed && scope.current() && custody.current() && this.now() <= typed.expires_at
            const remaining = Math.min(typed.expires_at + 1, options.expiresAt) - this.now()
            if (!Number.isSafeInteger(remaining) || remaining <= 0 || remaining > 601) throw new StaleMlsOperation()
            timer = setTimeout(cancel, remaining * 1000)
            // A child mutation in another tab invalidates synchronously, and a
            // bounded poll releases the custody lock even if consent never returns.
            poll = setInterval(() => { if (!live()) cancel() }, 50)
            const sharedAnswer = custody.derive(ecdh)
            const signing = this.vault.signLeafBindingV1(ctx, typed, async s => {
              if (!live()) return 'deny'
              const decision = await consent(s)
              return live() ? decision : 'deny'
            })
            const signed = await Promise.race([signing, cancelled])
            if (!signed || !live()) throw new StaleMlsOperation()
            const reply = checked(signed)
            return held = await host.create({ ...hostContext, current: live }, () => {
              const accepted = checked(this.vault.acceptSignReply(typed, reply))
              if (!live() || accepted.device !== device) throw new StaleMlsOperation()
              const shared = custody.accept(ecdh, sharedAnswer)
              try {
                const made: { session: Session; step: EngineStep } = pending.complete(BigInt(this.now()), ask.operation, hexToBytes(accepted.signature), shared)
                return { session: made.session, step: effect(made.session, made.step) }
              } finally { shared.fill(0) }
            }, {
              validate: async tx => {
                checked(await this.vault.checkRoomDevice(tx, ctx, device, credentialId, options.homeBox))
                for (const id of await mlsRoomIds(tx)) if ((await readMlsRoom(tx, id)).join?.operation === options.operation) throw new MlsRoomRefused('join-exists')
                if (!live()) throw new StaleMlsOperation()
              },
              persist: async (tx, session) => {
                if (session.installation() !== null || session.phase().type !== 'PendingJoin' || bytesToHex(session.homeBox()) !== '00'.repeat(32)) throw new InvalidPersonaRecord('Invalid pending join')
                await createMlsRoom(tx, { version: 1, session: bytesToHex(session.id()), generation: String(session.generation()), name: options.name,
                  keeper: options.keeper,
                  binding: { device, credentialId, rendezvousKey: rz, homeBox: options.homeBox, installation: null }, history: [],
                  join: { operation: options.operation, adderRz: options.adderRz, introductionBox: options.introductionBox, counter: String(options.counter), expiresAt: options.expiresAt } })
              },
            })
          } finally {
            if (timer !== undefined) clearTimeout(timer)
            if (poll !== undefined) clearInterval(poll)
            this.#cancel.delete(cancel); cancel()
            if (cleanupFailure) { wipe(held); throw cleanupFailure.error }
          }
        }, options.expiresAt)
      })
      if (result.state === 'active' && (!releaseCurrent() || this.now() >= Math.min(options.expiresAt, credentialExpiresAt) || this.now() > deadline)) return { state: 'pending', reason: 'stale', refused: false }
      released = true
      return result
    } catch (error) { if (error instanceof MlsRoomRefused) return { state: 'refused', reason: error.reason }; throw error }
    finally { if (!released) wipe(ownedResult) }
  }

  /** Recover an uncertain adoption by its stable caller operation, without
   * requiring the expired provisioned child or making another capability. */
  findJoin(context: MlsRoomContext, operation: string): Promise<MlsRoomResult<string | null>> {
    return this.#using<string | null>(context, async scope => {
      if (!hex(operation)) throw new MlsRoomRefused('malformed')
      return this.coordinator.readConfirmed(scope.ctx.persona, async tx => {
        checked(await this.vault.checkRoomDevice(tx, scope.ctx, scope.device, scope.credentialId))
        for (const id of await mlsRoomIds(tx)) {
          const room = await readMlsRoom(tx, id)
          if (room.join?.operation !== operation) continue
          if (room.binding.device !== scope.device || room.binding.credentialId !== scope.credentialId || room.binding.rendezvousKey !== scope.rz) throw new MlsRoomRefused('stale-device')
          return id
        }
        return null
      }, scope.current)
    })
  }

  async #using<T>(context: MlsRoomContext, work: (scope: MlsRoomOperationScope) => Promise<HostedMlsResult<T>>, validUntil = Infinity): Promise<MlsRoomResult<T>> {
    const run = () => this.#usingHeld(context, work, validUntil)
    return adminInvitationPreviewEnabled() && context.sessionId
      ? withAdminStorageEvidenceGate(context.vault.persona, context.sessionId, run) : run()
  }

  async #usingHeld<T>(context: MlsRoomContext, work: (scope: MlsRoomOperationScope) => Promise<HostedMlsResult<T>>, validUntil = Infinity): Promise<MlsRoomResult<T>> {
    const ctx = Object.freeze({ ...context.vault }), rz = context.rendezvousKey, epoch = this.#epoch
    const valid = context.current.bind(context)
    const current = () => epoch === this.#epoch && valid() && this.vault.current(ctx)
    let platform: InstanceType<Awaited<ReturnType<typeof loadMlsEngine>>['Platform']> | undefined
    let cancel: (() => void) | undefined, output: HostedMlsResult<T> | undefined, released = false
    const close = () => {
      const stopping = cancel; cancel = undefined
      try { if (stopping) { this.#cancel.delete(stopping); stopping() } }
      finally { const freeing = platform; platform = undefined; freeing?.free() }
    }
    try {
      if (!current()) throw new StaleMlsOperation()
      if (!hex(rz)) throw new MlsRoomRefused('malformed')
      const identity = checked(await this.vault.engineCredential(ctx)), wasm = await loadMlsEngine()
      requirePolicySupport(identity.revoked)
      if (!current()) throw new StaleMlsOperation()
      const live = () => current() && this.now() < Math.min(identity.device.credentialExpiresAt, validUntil)
      platform = new wasm.Platform(hexToBytes(identity.device.device), hexToBytes(rz), { fill: (n: number) => crypto.getRandomValues(new Uint8Array(n)) }, identity.revoked)
      const host = new BrowserMlsSessionHost<Session>(this.coordinator, async (id, plaintext, mark, tx) => {
        const room = await readMlsRoom(tx, bytesToHex(id))
        if (!roomProfileAllowed(room)) throw new MlsRoomRefused('experimental-disabled')
        return room.profile === 'InvitationAdmins2' ? (wasm.Session as any).openAdminInvitationSession(platform!, id, plaintext, mark, invitationRestart(tx, room))
          : room.invitation ? (wasm.Session as any).openInvitationSession(platform!, id, plaintext, mark, invitationRestart(tx, room))
          : wasm.Session.open(platform!, id, plaintext, mark)
      })
      cancel = () => host.invalidate(); this.#cancel.add(cancel)
      const c = identity.credential
      const value = output = await work({ host, wasm, platform, revoked: identity.revoked, device: identity.device.device, credentialId: identity.device.credentialId, credentialExpiresAt: identity.device.credentialExpiresAt,
        binding: { credential: { pubkey: hexToBytes(c.pubkey), createdAt: BigInt(c.created_at), tags: structuredClone(c.tags), content: c.content, sig: hexToBytes(c.sig) } },
        ctx, current: live, hostContext: { persona: ctx.persona, current: live }, rz })
      close()
      if (!live()) return { state: 'pending', reason: 'stale', refused: false }
      released = true
      return value
    } catch (error) {
      if (error instanceof MlsRoomRefused) return { state: 'refused', reason: error.reason }
      if (error instanceof StaleMlsOperation) return { state: 'pending', reason: 'stale', refused: false }
      throw error
    } finally {
      try { close() } finally { if (!released) wipe(output) }
    }
  }

  /** Caller supplies a box identity and installation from authenticated
   * capabilities. This API does not claim those transport checks itself. */
  create(context: MlsRoomContext, options: { name: string; homeBox: string; installation: string; expiresAt: number; experimentalInvitation?: boolean; experimentalAdminInvitation?: boolean }, consent: ConsentPrompt): Promise<MlsRoomResult<MlsRoomEffect>> {
    try { options = selectedRoomCreateOptions(options) } catch { return Promise.resolve({ state: 'refused', reason: 'experimental-disabled' }) }
    context = { ...context, experimentalInvitation: (options.experimentalInvitation === true || options.experimentalAdminInvitation === true) }
    return this.#using<MlsRoomEffect>(context, async scope => {
      const { host, wasm, platform, device, credentialId, ctx, current, hostContext, rz } = scope
      if (!hex(options.homeBox) || !hex(options.installation) || !Number.isSafeInteger(options.expiresAt) || typeof options.name !== 'string' || options.name.length < 1 || options.name.length > 120) throw new MlsRoomRefused('malformed')
      if (options.experimentalAdminInvitation && (!adminInvitationPreviewEnabled() || options.experimentalInvitation)) throw new MlsRoomRefused('experimental-disabled')
      if (options.experimentalInvitation && !invitationPreviewEnabled()) throw new MlsRoomRefused('experimental-disabled')
      const pending = (options.experimentalAdminInvitation ? (wasm.Session as any).prepareCreateAdminInvitationProfile : options.experimentalInvitation ? (wasm.Session as any).prepareCreateInvitationProfile : wasm.Session.prepareCreate)(platform, BigInt(this.now()), { ...scope.binding, homeBox: hexToBytes(options.homeBox), expiresAt: BigInt(options.expiresAt) }, hexToBytes(options.installation))
      let disposed = false, timer: ReturnType<typeof setTimeout> | undefined, wake!: () => void
      const cancelled = new Promise<undefined>(resolve => { wake = () => resolve(undefined) })
      let cleanupFailure: { error: unknown } | undefined, held: HostedMlsResult<MlsRoomEffect> | undefined
      const cancel = () => {
        if (disposed) return
        disposed = true
        try { pending.free() } catch (error) { cleanupFailure ??= { error } } finally { wake() }
      }
      this.#cancel.add(cancel)
      try {
        const ask: VmlsSignRequest = pending.request(), typed = request(ask)
        const remaining = Number(ask.expiresAt) - this.now()
        if (!Number.isSafeInteger(remaining) || remaining < 0 || remaining > 600) throw new StaleMlsOperation()
        timer = setTimeout(cancel, (remaining + 1) * 1000)
        const signed = await Promise.race([this.vault.signLeafBindingV1(ctx, typed, consent), cancelled])
        if (!signed || disposed || !current()) throw new StaleMlsOperation()
        const reply = checked(signed)
        const live = () => !disposed && current() && this.now() <= typed.expires_at && this.now() < options.expiresAt
        return held = await host.create({ ...hostContext, current: live }, () => {
          const accepted = checked(this.vault.acceptSignReply(typed, reply))
          if (!live() || accepted.device !== device) throw new StaleMlsOperation()
          const made: { session: Session; step: EngineStep } = pending.complete(BigInt(this.now()), ask.operation, hexToBytes(accepted.signature))
          return { session: made.session, step: effect(made.session, made.step) }
        }, {
          validate: async tx => { checked(await this.vault.checkRoomDevice(tx, ctx, device, credentialId, options.homeBox)) },
          persist: async (tx, session) => {
            const anchor = (options.experimentalInvitation || options.experimentalAdminInvitation) ? invitationAnchor(undefined, true) : undefined
            if ((options.experimentalInvitation || options.experimentalAdminInvitation) && !anchor) throw new MlsRoomRefused('local-state-loss')
            const room: MlsRoomRecord = { version: 1, session: bytesToHex(session.id()), generation: String(session.generation()), name: options.name,
              ...((options.experimentalInvitation || options.experimentalAdminInvitation) ? {} : { keeper: ctx.persona }), ...((options.experimentalInvitation || options.experimentalAdminInvitation) ? { profile: options.experimentalAdminInvitation ? 'InvitationAdmins2' as const : 'Invitation1' as const, invitation: { ...(options.experimentalAdminInvitation ? { adminSetCommitment: currentAdminRoles(session as unknown as AdminSession).adminSetCommitment } : {}), groupId: bytesToHex(session.groupId()), groupInstallation: options.installation, hostInstallation: tx.installation, localAnchor: anchor! } } : {}), binding: { device, credentialId, rendezvousKey: rz, homeBox: options.homeBox, installation: options.installation }, history: [] }
            await createMlsRoom(tx, room)
          },
        })
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        this.#cancel.delete(cancel); cancel()
        if (cleanupFailure) { wipe(held); throw cleanupFailure.error }
      }
    }, options.expiresAt)
  }

  #edits<T>(ctx: VaultContext, expected: { device: string; credentialId: string; rz: string }, id: string,
    use: (room: MlsRoomRecord, tx: Parameters<NonNullable<MlsSessionEdits<Session, T>['before']>>[0], session: Session) => void | Promise<void>,
    persist?: (room: MlsRoomRecord, session: Session, value: T, tx: Parameters<NonNullable<MlsSessionEdits<Session, T>['persist']>>[0]) => void | Promise<void>,
    needsConsent: () => boolean = () => false): MlsSessionEdits<Session, T> {
    let room: MlsRoomRecord
    return {
      before: async (tx, session) => {
        room = await readMlsRoom(tx, id)
        const b = room.binding
        const installation: Uint8Array | null = session.installation()
        if (room.profile === 'InvitationAdmins2' && (session as any).profile() !== 'InvitationAdmins2' || room.invitation && room.profile !== 'InvitationAdmins2' && (session as any).profile() !== 'Invitation1') throw new InvalidPersonaRecord('Room profile differs from native snapshot')
        if (room.generation !== String(session.generation()) || bytesToHex(session.homeBox()) !== (b.installation === null ? '00'.repeat(32) : b.homeBox) || (installation === null ? null : bytesToHex(installation)) !== b.installation) throw new InvalidPersonaRecord('Room and session binding differ')
        if (b.device !== expected.device || b.credentialId !== expected.credentialId || b.rendezvousKey !== expected.rz) throw new MlsRoomRefused('stale-device')
        checked(await this.vault.checkRoomDevice(tx, ctx, b.device, b.credentialId, needsConsent() ? b.homeBox : undefined))
        await use(room, tx, session)
      },
      persist: async (tx, session, value) => {
        const events = (value as Partial<MlsRoomEffect> | undefined)?.events
        if (events) rememberMlsOrdering(room, events)
        const redeposited = events?.filter(event => event.type === 'CommitRedeposited') ?? []
        if (redeposited.length) {
          const slots = ((value as Partial<MlsRoomEffect> | undefined)?.outbound ?? []).filter((item: MlsOutbound) => item.destination.type === 'CommitSlot') as MlsOutbound[]
          if (redeposited.length !== 1 || slots.length !== 1 || slots[0].destination.type !== 'CommitSlot' || redeposited[0].attempt !== slots[0].destination.attempt) throw new InvalidPersonaRecord('Ambiguous pending commit redeposition')
          const slot = slots[0], destination = slot.destination as Extract<MlsDestination, { type: 'CommitSlot' }>
          for (const candidate of room.pendingAdds ?? []) if (!candidate.readback && candidate.proposal.epoch === String(destination.epoch)) {
            if (bytesToHex(destination.homeBox) !== candidate.route.homeBox || destination.attempt <= (candidate.carrier?.attempt ?? candidate.proposal.attempt)) throw new InvalidPersonaRecord('Pending Add redeposition binding differs')
            candidate.carrier = { recordId: bytesToHex(slot.recordId), mailbox: bytesToHex(slot.mailbox), envelopeHash: bytesToHex(sha256(slot.envelope)), attempt: destination.attempt }
          }
        }
        await persist?.(room, session, value, tx)
        if (room.profile === 'InvitationAdmins2' && session.phase().type === 'Active') room.invitation!.adminSetCommitment = currentAdminRoles(session as unknown as AdminSession).adminSetCommitment
        room.generation = String(session.generation())
        await saveMlsRoom(tx, room)
      },
    }
  }

  /** Register and add capabilities already opened through the invitation's
   * authenticated Introduction. This method takes ownership immediately,
   * snapshots metadata through the genuine WASM method, registers every D5
   * package before opening the Add transaction, then rechecks the snapshots
   * against the handles consumed by Session.add. Candidate device gates span
   * registration and actual witness settlement; retained keeper holds are
   * checked before registration and again in the final transaction. */
  async addCapabilities(context: MlsRoomContext, id: string, supplied: Capability[], client: BrowserMlsBoxClient | undefined, boxNow: number, signedRegistration?: Uint8Array): Promise<MlsAddResult> {
    context = { ...context, sessionId: id }
    const capabilities = [...supplied], registration = signedRegistration?.slice()
    const epoch = this.#epoch, valid = context.current.bind(context)
    context = { ...context, vault: { ...context.vault }, current: () => epoch === this.#epoch && valid() }
    let consumed = false
    try {
      const wasm = await loadMlsEngine()
      if ((!registration && !(client instanceof BrowserMlsBoxClient)) || registration && !(invitationPreviewEnabled() || adminInvitationPreviewEnabled()) || !Number.isSafeInteger(boxNow) || boxNow < 0 ||
          capabilities.length < 1 || capabilities.length > 64 || capabilities.some(capability => !(capability instanceof wasm.Capability))) throw new MlsRoomRefused('malformed')
      const binding = (capability: Capability) => {
        const info = wasm.Capability.prototype.info.call(capability), expiresAt = Number(info.expiresAt)
        const route: MlsPackageRoute = { packageId: bytesToHex(info.packageId), welcomeMailbox: bytesToHex(info.welcomeMailbox),
          homeBox: bytesToHex(info.homeBox), leafId: bytesToHex(info.leafId), expiresAt }
        const candidate = { identity: bytesToHex(info.identity), device: bytesToHex(info.device), credentialId: bytesToHex(info.credentialId),
          bindingExpiresAt: Number(info.bindingExpiresAt), credentialExpiresAt: Number(info.credentialExpiresAt), route: Object.freeze(route) }
        if (![route.packageId, route.welcomeMailbox, route.homeBox, route.leafId].every(hex) || !Number.isSafeInteger(expiresAt) ||
            expiresAt <= boxNow || expiresAt - boxNow > 7 * 86400 || expiresAt <= this.now() ||
            ![candidate.identity, candidate.device, candidate.credentialId].every(hex) ||
            ![candidate.bindingExpiresAt, candidate.credentialExpiresAt].every(at => Number.isSafeInteger(at) && at > this.now() && at > boxNow)) throw new MlsRoomRefused('invalid-package-route')
        return Object.freeze(candidate)
      }
      const candidates = capabilities.map(binding), routes = candidates.map(candidate => candidate.route)
      return await withMlsDeviceAdmissionGate(candidates.map(candidate => candidate.device), 'shared', () => this.#using<MlsRoomEffect>(context, async scope => {
        if (!scope.current() || !registration && !BrowserMlsBoxClient.prototype.isCurrent.call(client)) throw new StaleMlsOperation()
        let room: MlsRoomRecord
        const validate = async (session: Session, tx: PersonaReader) => {
          if (room.profile === 'InvitationAdmins2' && !currentAdminRoles(session as unknown as AdminSession).ownIsAdmin) throw new MlsRoomRefused('admin-required')
          const watched = new Set((session.watchList() as MlsWatch[]).map(item => bytesToHex(item.mailbox))), known = room.packages ?? []
          const retained = room.pendingAdds ?? []
          if (retained.length + candidates.length > 64 || candidates.some(candidate => retained.some(item =>
              item.route.leafId === candidate.route.leafId || item.route.packageId === candidate.route.packageId || item.route.welcomeMailbox === candidate.route.welcomeMailbox))) throw new MlsRoomRefused('pending-add-full')
          if (room.invitation && !registration) throw new MlsRoomRefused('registration-receipt-required')
          if (registration && !room.invitation) throw new MlsRoomRefused('wrong-profile')
          if (room.binding.installation === null) throw new MlsRoomRefused('not-joined')
          if (!registration && client!.box !== room.binding.homeBox || routes.some(route => route.homeBox !== room.binding.homeBox || watched.has(route.welcomeMailbox))) throw new MlsRoomRefused('invalid-package-route')
          if (known.length + routes.length > 64 || new Set([...known, ...routes].map(route => route.packageId)).size !== known.length + routes.length ||
              new Set([...known, ...routes].map(route => route.welcomeMailbox)).size !== known.length + routes.length) throw new MlsRoomRefused('package-route-full')
          capabilities.forEach((capability, index) => {
            if (JSON.stringify(binding(capability)) !== JSON.stringify(candidates[index])) throw new MlsRoomRefused('invalid-package-route')
          })
          const journal = await readMlsMembership(tx)
          if (journal.inbox && journal.inbox.keeper !== scope.ctx.persona) throw new InvalidPersonaRecord('Keeper Add admission belongs to another persona')
          for (const candidate of candidates) {
            const hold = journal.inbox?.prompts.find(prompt => ['approved', 'done'].includes(prompt.state) && prompt.request.device === candidate.device)
            if (hold) throw new MlsRoomRefused(hold.request.sender === candidate.identity ? 'compromised-device-admission' : 'device-person-conflict')
          }
          if (registration) for (const route of routes) verifyInvitationRegistrationReceipt(registration, { node: route.homeBox, installation: room.invitation!.groupInstallation, packageId: route.packageId, welcomeMailbox: route.welcomeMailbox, expiresAt: route.expiresAt }, this.now())
          await assertMembershipMutationAllowed(tx, scope.wasm, id, room, scope.ctx.persona, session)
        }
        const checked = await scope.host.step(scope.hostContext, id, session => ({ snapshot: null, value: undefined }),
          this.#edits(scope.ctx, scope, id, async (r, tx, session) => { room = r; await validate(session, tx) }))
        if (checked.state !== 'active') return checked
        for (const route of registration ? [] : routes) {
          if (!scope.current() || !registration && !BrowserMlsBoxClient.prototype.isCurrent.call(client)) throw new StaleMlsOperation()
          capabilities.forEach((capability, index) => {
            if (JSON.stringify(binding(capability)) !== JSON.stringify(candidates[index])) throw new MlsRoomRefused('invalid-package-route')
          })
          const packageId = hexToBytes(route.packageId), mailbox = hexToBytes(route.welcomeMailbox)
          try {
            const answer = await BrowserMlsBoxClient.prototype.registerPackageSettled.call(client, packageId, mailbox, route.expiresAt, boxNow)
            if (answer.state !== 'ok') throw new PackageRegistrationStopped(answer)
          } finally { packageId.fill(0); mailbox.fill(0) }
        }
        if (!scope.current() || !registration && !BrowserMlsBoxClient.prototype.isCurrent.call(client)) throw new StaleMlsOperation()
        return scope.host.step(scope.hostContext, id, session => {
          capabilities.forEach((capability, index) => {
            if (JSON.stringify(binding(capability)) !== JSON.stringify(candidates[index])) throw new MlsRoomRefused('invalid-package-route')
          })
          consumed = true
          return effect(session, session.add(BigInt(this.now()), capabilities))
        }, this.#edits(scope.ctx, scope, id, async (r, tx, session) => { room = r; await validate(session, tx) },
          (r, session, value) => {
            const slots = value.outbound.filter((item: MlsOutbound) => item.destination.type === 'CommitSlot') as MlsOutbound[]
            if (slots.length !== 1 || slots[0].destination.type !== 'CommitSlot' || bytesToHex(slots[0].destination.homeBox) !== r.binding.homeBox) throw new InvalidPersonaRecord('Add proposal has no exact commit slot')
            const slot = slots[0], destination = slot.destination as Extract<MlsDestination, { type: 'CommitSlot' }>
            const proposal: MlsPendingAdd['proposal'] = { generation: String(session.generation()), recordId: bytesToHex(slot.recordId),
              mailbox: bytesToHex(slot.mailbox), envelopeHash: bytesToHex(sha256(slot.envelope)), epoch: String(destination.epoch), attempt: destination.attempt }
            r.pendingAdds = [...(r.pendingAdds ?? []), ...candidates.map(candidate => ({ ...structuredClone(candidate), proposal: { ...proposal } }))]
            r.packages = [...(r.packages ?? []), ...routes]
          }))
        }))
    } catch (error) {
      if (error instanceof MlsRoomRefused) return { state: 'refused', reason: error.reason }
      if (error instanceof PackageRegistrationStopped) return { state: 'transport', answer: error.answer }
      throw error
    } finally { registration?.fill(0); if (!consumed) freeCapabilities(capabilities) }
  }

  removeDevice(context: MlsRoomContext, id: string, options: { operation: string; leafId: string; members: MlsMemberStatus[]; grants: VmlsGrantRef[]; compromised: boolean; request?: MlsRemovalRecord['request'] }): Promise<MlsRoomResult<MlsRemovalStatus>> {
    context = { ...context, sessionId: id }
    return this.#beginRemoval(context, id, { ...options, kind: 'device', target: options.leafId })
  }

  removePerson(context: MlsRoomContext, id: string, options: { operation: string; identity: string; members: MlsMemberStatus[]; grants: VmlsGrantRef[]; compromised: boolean }): Promise<MlsRoomResult<MlsRemovalStatus>> {
    context = { ...context, sessionId: id }
    return this.#beginRemoval(context, id, { ...options, kind: 'person', target: options.identity })
  }

  /** Receiver-side removal is bound to the exact witnessed operator approval
   * in the same transaction that creates or reopens its engine journal. */
  async removeRequestedDevice(context: MlsRoomContext, id: string, approval: string, leafId: string): Promise<MlsRoomResult<MlsRemovalStatus>> {
    context = { ...context, sessionId: id }
    let options: { operation: string; leafId: string; members: MlsMemberStatus[]; grants: VmlsGrantRef[]; compromised: boolean } | undefined
    const read = await this.#using<void>(context, async scope => {
      return scope.host.step(scope.hostContext, id, () => ({ snapshot: null, value: undefined }), this.#edits(scope.ctx, scope, id, async (room, tx, session) => {
        const journal = await readMlsMembership(tx), prompt = journal.inbox?.prompts.find(item => item.operation === approval)
        const intent = prompt?.approval?.rooms.find(item => item.session === id && item.member.leafId === leafId && (item.action === 'remove' || item.action === 'pending-add'))
        if (!prompt || prompt.state !== 'approved' || !intent || room.keeper !== scope.ctx.persona || prompt.request.keeper !== scope.ctx.persona || room.binding.rendezvousKey !== intent.rendezvousKey) throw new MlsRoomRefused('unapproved-request')
        const candidate = intent.pendingAdd && room.pendingAdds?.find(item => JSON.stringify((({ readback: _readback, carrier: _carrier, ...stable }) => stable)(item)) === JSON.stringify(intent.pendingAdd))
        const member = memberStatuses(session).find(item => item.leafId === leafId)
        if (intent.pendingAdd && (!candidate?.readback || !member || !mlsPendingAddMatches(candidate, member))) throw new MlsRoomRefused('pending-add-unresolved')
        options = { operation: intent.operation, leafId, members: [structuredClone(intent.pendingAdd ? member! : intent.member)], compromised: true,
          grants: prompt.approval!.grants.filter(grant => grant.node === intent.member.homeBox).map(grant => ({ node: hexToBytes(grant.node), grant: hexToBytes(grant.reference), keeper: true })) }
      }))
    })
    if (read.state !== 'active') return read
    return this.#beginRemoval(context, id, { ...options!, kind: 'device', target: leafId, keeperApproval: approval })
  }

  #beginRemoval(context: MlsRoomContext, id: string, options: { operation: string; kind: 'device' | 'person'; target: string; members: MlsMemberStatus[]; grants: VmlsGrantRef[]; compromised: boolean; request?: MlsRemovalRecord['request']; keeperApproval?: string }): Promise<MlsRoomResult<MlsRemovalStatus>> {
    context = { ...context, sessionId: id }
    if (options.request !== undefined && !validRequest(options.request)) return Promise.resolve({ state: 'refused', reason: 'malformed' })
    const grants = options.grants.map(grant => ({ node: grant.node.slice(), grant: grant.grant.slice(), keeper: grant.keeper }))
    const members = structuredClone(options.members).sort((a, b) => a.leafId.localeCompare(b.leafId))
    options = { ...options, members, grants, ...(options.request ? { request: structuredClone(options.request) } : {}) }
    return this.#using<MlsRemovalStatus>(context, async scope => {
      if (!hex(options.operation) || !hex(options.target) || typeof options.compromised !== 'boolean') throw new MlsRoomRefused('malformed')
      let room!: MlsRoomRecord, journal!: Awaited<ReturnType<typeof readMlsMembership>>, record: MlsRemovalRecord | undefined, removal: VmlsRemoval | undefined, encoded: Uint8Array | undefined
      try {
        return await scope.host.step(scope.hostContext, id, session => {
          if (record) {
            removal = decodeRemoval(scope.wasm, record, { keeper: room.keeper, persona: scope.ctx.persona })
            const expected = grants.map(grantKey), actual = removal.grants().map(item => grantKey(item.grant))
            if (JSON.stringify(expected) !== JSON.stringify(actual) || JSON.stringify(record.request) !== JSON.stringify(options.request)) throw new MlsRoomRefused('replay')
          } else {
            const actual = memberStatuses(session).filter(member => options.kind === 'person' ? member.identity === options.target : member.leafId === options.target)
              .sort((a, b) => a.leafId.localeCompare(b.leafId))
            if (!members.length || JSON.stringify(actual) !== JSON.stringify(members)) throw new MlsRoomRefused('replay')
            const memberGrants = grants.map(grantKey).filter(grant => !grant.keeper)
            if (options.request) {
              const expected = options.request.boxes.map(node => ({ node, grant: vmlsMemberGrantReference(node, options.request!.device), keeper: false }))
              const observedBoxes = [...new Set(actual.map(member => member.homeBox))].sort()
              if (options.kind !== 'device' || actual.length !== 1 || actual[0].device !== options.request.device ||
                  actual[0].identity !== scope.ctx.persona || !room.keeper || options.request.keeper !== room.keeper ||
                  options.request.keeper === scope.ctx.persona || JSON.stringify(options.request.sessions) !== JSON.stringify([id]) ||
                  JSON.stringify(options.request.boxes) !== JSON.stringify(observedBoxes) ||
                  JSON.stringify(grants.map(grantKey)) !== JSON.stringify(expected)) throw new MlsRoomRefused('malformed')
            } else if (memberGrants.length) throw new MlsRoomRefused('malformed')
            removal = options.kind === 'device'
              ? scope.wasm.removalDevice(session, hexToBytes(options.target), grants)
              : scope.wasm.removalPerson(session, hexToBytes(options.target), grants)
            encoded = removal.encode()
            record = { operation: options.operation, session: id, kind: options.kind, target: options.target, compromised: options.compromised,
              createdAt: this.now(), attempts: 0, failure: null, journal: bytesToHex(encoded),
              ...(options.request ? { request: structuredClone(options.request) } : {}) }
          }
          return { snapshot: null, value: removalStatus(record, removal, session) }
        }, this.#edits(scope.ctx, scope, id, async (value, tx, session) => {
          room = value
          journal = await readMlsMembership(tx)
          if (options.keeperApproval) {
            const prompt = journal.inbox?.prompts.find(item => item.operation === options.keeperApproval)
            const intent = prompt?.approval?.rooms.find(item => item.session === id && item.operation === options.operation && (item.action === 'remove' || item.action === 'pending-add'))
            const candidate = intent?.pendingAdd && room.pendingAdds?.find(item => JSON.stringify((({ readback: _readback, carrier: _carrier, ...stable }) => stable)(item)) === JSON.stringify(intent.pendingAdd))
            const member = intent?.pendingAdd && memberStatuses(session).find(item => item.leafId === intent.member.leafId)
            const expected = prompt?.approval?.grants.filter(grant => grant.node === intent?.member.homeBox).map(grant => ({ node: grant.node, grant: grant.reference, keeper: true }))
            if (!prompt || prompt.state !== 'approved' || !intent || room.keeper !== scope.ctx.persona || prompt.request.keeper !== scope.ctx.persona ||
                room.binding.rendezvousKey !== intent.rendezvousKey || options.kind !== 'device' || options.target !== intent.member.leafId || !options.compromised || options.request ||
                JSON.stringify(options.members) !== JSON.stringify([intent.pendingAdd ? member : intent.member]) || intent.pendingAdd && (!candidate?.readback || !member || !mlsPendingAddMatches(candidate, member)) || JSON.stringify(grants.map(grantKey)) !== JSON.stringify(expected)) throw new MlsRoomRefused('unapproved-request')
          }
          record = journal.removals.find(item => item.operation === options.operation)
          if (record && (record.session !== id || record.kind !== options.kind || record.target !== options.target || record.compromised !== options.compromised)) throw new MlsRoomRefused('replay')
          if (!record && journal.removals.length >= MAX_MLS_REMOVALS) throw new MlsRoomRefused('membership-full')
        }, async (_room, _session, _value, tx) => {
          if (record && !journal.removals.some(item => item.operation === record!.operation)) {
            journal.removals.push(record)
            await saveMlsMembership(tx, journal)
          }
        }))
      } finally { removal?.free(); encoded?.fill(0) }
    }).finally(() => { for (const grant of grants) { grant.node.fill(0); grant.grant.fill(0) } })
  }

  membership(context: MlsRoomContext, id: string): Promise<MlsRoomResult<MlsRemovalStatus[]>> {
    context = { ...context, sessionId: id }
    return this.#using<MlsRemovalStatus[]>(context, async scope => {
      let room!: MlsRoomRecord, records: MlsRemovalRecord[] = []
      return scope.host.step(scope.hostContext, id, session => {
        const statuses: MlsRemovalStatus[] = []
        for (const record of records) {
          const removal = decodeRemoval(scope.wasm, record, { keeper: room.keeper, persona: scope.ctx.persona })
          try { statuses.push(removalStatus(record, removal, session)) } finally { removal.free() }
        }
        return { snapshot: null, value: statuses }
      }, this.#edits(scope.ctx, scope, id, async (value, tx) => {
        room = value
        records = (await readMlsMembership(tx)).removals.filter(record => record.session === id)
      }))
    })
  }

  /** Current verified group bindings for membership controls. The browser
   * never derives this roster from presence, profiles or saved invitations. */
  members(context: MlsRoomContext, id: string): Promise<MlsRoomResult<MlsMemberStatus[]>> {
    context = { ...context, sessionId: id }
    return this.#using<MlsMemberStatus[]>(context, async scope => {
      let room!: MlsRoomRecord
      return scope.host.step(scope.hostContext, id, session => ({ snapshot: null, value: memberStatuses(session) }),
        this.#edits<MlsMemberStatus[]>(scope.ctx, scope, id, value => { room = value }, async (_room, _session, members, tx) => {
          try { await rememberStandaloneRevocations(tx, scope.ctx.persona, room.keeper, id, members, this.now()) }
          catch (error) { if (error instanceof MlsRevocationOutboxFull) throw new MlsRoomRefused('revocation-outbox-full'); throw error }
        }))
    })
  }

  /** Explicit Admin2 storage request only. Uses the actual host and witness;
   * no room keeper, role change or membership Remove is created. */
  async prepareAdminStorageRevocation(context: MlsRoomContext, id: string, input: AdminStorageRequestSelection): Promise<MlsRoomResult<{ operation: string }>> {
    context = { ...context, sessionId: id }
    const selected = { ...structuredClone(input), source: { session: id, leaf: input.leaf } }
    const isolation = await this.coordinator.transact(context.vault.persona, tx => isolateLegacyStorageRequests(tx), context.current)
    if (isolation.state !== 'active') return isolation
    if (isolation.value !== 'ready') return { state: 'refused', reason: 'storage-outbox-recovery-fenced' }
    const prepare = () => this.#using<{ operation: string }>(context, async scope => scope.host.step(scope.hostContext, id, session => {
      if ((session as unknown as AdminSession).profile() !== 'InvitationAdmins2' || session.phase().type !== 'Active') throw new MlsRoomRefused('wrong-profile')
      const target = adminStorageRequestTarget(scope.ctx.persona, scope.device, memberStatuses(session), selected, this.now())
      return { snapshot: null, value: { operation: mlsStandaloneRevocationOperation(scope.ctx.persona, selected.expectedStorageKeeper, target.device) } }
    }, this.#edits(scope.ctx, scope, id, room => {
      if (room.profile !== 'InvitationAdmins2' || room.keeper !== undefined) throw new MlsRoomRefused('wrong-profile')
    }, async (_room, session, _value, tx) => {
      const target = adminStorageRequestTarget(scope.ctx.persona, scope.device, memberStatuses(session), selected, this.now())
      await retainAdminStorageRequest(tx, scope.ctx.persona, scope.device, target, selected)
      await rememberStandaloneRevocations(storageOutboxTransaction(tx), scope.ctx.persona, selected.expectedStorageKeeper, id, [target], this.now())
    })))
    // Resolve only the lock key first. The locked transaction above reopens
    // the actual native roster and validates every authority field again.
    const observed = await this.members(context, id)
    if (observed.state !== 'active') return observed
    const target = observed.value.find(member => member.leafId === selected.leaf)
    if (!target || !hex(target.device)) throw new MlsRoomRefused('not-current-member')
    return withAdminStorageRequestGate(context.vault.persona,
      mlsStandaloneRevocationOperation(context.vault.persona, selected.expectedStorageKeeper, target.device), prepare)
  }

  /** Fresh native own+target evidence remains stable under the current
   * Admin2 room-operation gate while the private outbox settles. No handle is
   * retained across coordinator calls; no MLS membership mutation occurs. */
  withAdminStorageSend<T>(context: MlsRoomContext, id: string, operation: string, input: AdminStorageRequestSelection,
    send: (current: () => boolean) => Promise<HostedMlsResult<T>>): Promise<MlsRoomResult<T>> {
    context = { ...context, sessionId: id }
    const selected = structuredClone(input)
    return this.#using<T>(context, async scope => {
      const evidence = await scope.host.step<{ expiresAt: number }>(scope.hostContext, id, session => {
        if ((session as unknown as AdminSession).profile() !== 'InvitationAdmins2' || session.phase().type !== 'Active') throw new MlsRoomRefused('wrong-profile')
        const members = memberStatuses(session), target = adminStorageRequestTarget(scope.ctx.persona, scope.device, members, selected, this.now())
        if (operation !== mlsStandaloneRevocationOperation(scope.ctx.persona, selected.expectedStorageKeeper, target.device)) throw new MlsRoomRefused('stale-device')
        const own = members.find(member => member.own)!
        return { snapshot: null, value: { expiresAt: Math.min(own.bindingExpiresAt, target.bindingExpiresAt) } }
      }, this.#edits(scope.ctx, scope, id, room => {
        if (room.profile !== 'InvitationAdmins2' || room.keeper !== undefined) throw new MlsRoomRefused('wrong-profile')
      }))
      if (evidence.state !== 'active') return evidence
      const current = () => scope.current() && this.now() < evidence.value.expiresAt
      if (!current()) return { state: 'pending', reason: 'stale', refused: false }
      return send(current)
    })
  }

  driveRemoval(context: MlsRoomContext, id: string, operation: string): Promise<MlsRoomResult<MlsRemovalEffect>> {
    context = { ...context, sessionId: id }
    return this.#using<MlsRemovalEffect>(context, async scope => {
      if (!hex(operation)) throw new MlsRoomRefused('malformed')
      let room!: MlsRoomRecord, journal!: Awaited<ReturnType<typeof readMlsMembership>>, record!: MlsRemovalRecord, removal: VmlsRemoval | undefined
      let driven: HostedMlsResult<MlsRemovalEffect>
      try {
        driven = await scope.host.step<MlsRemovalEffect>(scope.hostContext, id, session => {
          removal = decodeRemoval(scope.wasm, record, { keeper: room.keeper, persona: scope.ctx.persona })
          let step: EngineStep = { snapshot: null, events: [], outbound: [] }
          const next = removal.next(session)
          if (removal.mls() === 'Failed') {
            if (next.type !== 'Done') return removalEffect(session, step, removalStatus(record, removal, session))
            removal.setMls('Pending'); record.failure = null
          }
          if (next.type === 'Propose') {
            if (record.attempts >= 1000) {
              removal.setMls('Failed'); record.failure = 'AttemptLimit'
            } else {
              record.attempts++
              try { step = session.remove(BigInt(this.now()), next.leafIds) }
              catch (error) {
                const failure = typeof (error as any)?.code === 'string' ? (error as any).code : 'RemoveFailed'
                if (DEFERRED_REMOVAL.has(failure)) record.attempts--
                else { removal.setMls('Failed'); record.failure = failure }
              }
            }
          }
          record.journal = bytesToHex(removal.encode())
          return removalEffect(session, step, removalStatus(record, removal, session))
        }, this.#edits(scope.ctx, scope, id, async (value, tx) => {
          room = value
          journal = await readMlsMembership(tx)
          const found = journal.removals.find(item => item.operation === operation && item.session === id)
          if (!found) throw new MlsRoomRefused('unknown-removal')
          record = found
        }, async (_room, _session, _value, tx) => { await saveMlsMembership(tx, journal) }))
      } finally { removal?.free(); removal = undefined }
      if (driven.state !== 'active' || driven.value.membership.mls !== 'Pending' || driven.value.membership.next.type !== 'Done') return driven
      return scope.host.witnessed<MlsRemovalEffect>(scope.hostContext, id, async (session, witness, tx) => {
        const room = await readMlsRoom(tx, id), stored = await readMlsMembership(tx), found = stored.removals.find(item => item.operation === operation && item.session === id)
        if (!found) throw new MlsRoomRefused('unknown-removal')
        const committed = decodeRemoval(scope.wasm, found, { keeper: room.keeper, persona: scope.ctx.persona })
        try {
          witness.mlsCommitted(committed, session)
          found.failure = null; found.journal = bytesToHex(committed.encode())
          await saveMlsMembership(tx, stored)
          return removalEffectValue(session, committed, found)
        } finally { committed.free() }
      })
    })
  }

  retryRemoval(context: MlsRoomContext, id: string, operation: string): Promise<MlsRoomResult<MlsRemovalStatus>> {
    context = { ...context, sessionId: id }
    return this.#changeRemoval(context, id, operation, removal => removal.setMls('Pending'))
  }

  setRemovalCredential(context: MlsRoomContext, id: string, operation: string, state: VmlsCredentialState): Promise<MlsRoomResult<MlsRemovalStatus>> {
    context = { ...context, sessionId: id }
    return this.#changeRemoval(context, id, operation, removal => {
      if (!['Unchanged', 'Revoked', 'Pending', 'Failed'].includes(state)) throw new MlsRoomRefused('malformed')
      removal.setCredential(state)
    })
  }

  setRemovalGrant(context: MlsRoomContext, id: string, operation: string, grant: string, state: VmlsGrantState): Promise<MlsRoomResult<MlsRemovalStatus>> {
    context = { ...context, sessionId: id }
    return this.#changeRemoval(context, id, operation, removal => {
      if (!hex(grant) || !validGrantState(state)) throw new MlsRoomRefused('malformed')
      removal.setGrant(hexToBytes(grant), state)
    })
  }

  setRemovalGrants(context: MlsRoomContext, id: string, operation: string,
    grants: readonly { grant: string; state: VmlsGrantState }[]): Promise<MlsRoomResult<MlsRemovalStatus>> {
    const copy = structuredClone(grants)
    if (!copy.length || copy.length > 64 || copy.some(item => !item || typeof item !== 'object' || !exactKeys(item, 'grant,state') ||
        !hex(item.grant) || !validGrantState(item.state)) || new Set(copy.map(item => item.grant)).size !== copy.length) {
      return Promise.resolve({ state: 'refused', reason: 'malformed' })
    }
    return this.#changeRemoval(context, id, operation, removal => {
      for (const item of copy) removal.setGrant(hexToBytes(item.grant), item.state)
    })
  }

  roomRevocationAuthority(context: MlsRoomContext, id: string): Promise<MlsRoomResult<{ name: string; keeper?: string }>> {
    context = { ...context, sessionId: id }
    return this.#using(context, async scope => {
      let room: MlsRoomRecord
      return scope.host.step(scope.hostContext, id, () => ({ snapshot: null, value: { name: room.name, ...(room.keeper ? { keeper: room.keeper } : {}) } }),
        this.#edits(scope.ctx, scope, id, value => { room = value }))
    })
  }

  #changeRemoval(context: MlsRoomContext, id: string, operation: string, change: (removal: VmlsRemoval) => void): Promise<MlsRoomResult<MlsRemovalStatus>> {
    context = { ...context, sessionId: id }
    return this.#using<MlsRemovalStatus>(context, async scope => {
      if (!hex(operation)) throw new MlsRoomRefused('malformed')
      let room!: MlsRoomRecord, journal!: Awaited<ReturnType<typeof readMlsMembership>>, record!: MlsRemovalRecord, removal: VmlsRemoval | undefined
      try {
        return await scope.host.step(scope.hostContext, id, session => {
          removal = decodeRemoval(scope.wasm, record, { keeper: room.keeper, persona: scope.ctx.persona }); change(removal)
          record.failure = null; record.journal = bytesToHex(removal.encode())
          return { snapshot: null, value: removalStatus(record, removal, session) }
        }, this.#edits(scope.ctx, scope, id, async (value, tx) => {
          room = value
          journal = await readMlsMembership(tx)
          const found = journal.removals.find(item => item.operation === operation && item.session === id)
          if (!found) throw new MlsRoomRefused('unknown-removal')
          record = found
        }, async (_room, _session, _value, tx) => { await saveMlsMembership(tx, journal) }))
      } finally { removal?.free() }
    })
  }

  update(context: MlsRoomContext, id: string, expiresAt: number, consent: ConsentPrompt): Promise<MlsRoomResult<MlsRoomEffect>> {
    context = { ...context, sessionId: id }
    return this.#using<MlsRoomEffect>(context, async scope => {
      if (!Number.isSafeInteger(expiresAt)) throw new MlsRoomRefused('malformed')
      let room: MlsRoomRecord, typed: SignLeafBindingRequest, signed: SignLeafBindingReply, signatureReturned = false
      return scope.host.signedStep({ ...scope.hostContext, current: () => scope.current() && this.now() < expiresAt }, id,
        s => { if (room.binding.installation === null) throw new MlsRoomRefused('not-joined'); return s.prepareUpdate(BigInt(this.now()), { ...scope.binding, homeBox: hexToBytes(room.binding.homeBox), expiresAt: BigInt(expiresAt) }) as VmlsSignRequest },
        async ask => { typed = request(ask); signed = checked(await this.vault.signLeafBindingV1(scope.ctx, typed, consent)); signatureReturned = true; return signed },
        (s, ask) => {
          const reply = checked(this.vault.acceptSignReply(typed, signed))
          if (reply.device !== scope.device || this.now() >= expiresAt) throw new StaleMlsOperation()
          return effect(s, s.completeUpdate(BigInt(this.now()), ask.operation, hexToBytes(reply.signature)))
        }, this.#edits(scope.ctx, scope, id, r => { room = r }, undefined, () => signatureReturned), this.now)
    }, expiresAt)
  }

  /** Actual loaded MLS group id, not the local session id or an authority
   * assertion. Pending joins return null until exact-group Welcome adoption. */
  groupId(context: MlsRoomContext, id: string): Promise<MlsRoomResult<string | null>> {
    context = { ...context, sessionId: id }
    return this.#using<string | null>(context, async scope => scope.host.step<string | null>(scope.hostContext, id, session => {
      const group = session.groupId()
      return { snapshot: null, value: group ? bytesToHex(group) : null }
    }, this.#edits(scope.ctx, scope, id, () => undefined)))
  }

  read(context: MlsRoomContext, id: string) {
    context = { ...context, sessionId: id }
    return this.#using(context, async scope => {
      let room: MlsRoomRecord, destination: string | undefined
      return scope.host.step(scope.hostContext, id, s => ({ snapshot: null, value: { name: room.name, session: id,
        ...(destination ? { destination } : {}),
        generation: String(s.generation()), phase: s.phase(), updateRequired: s.updateRequired(), members: memberStatuses(s), ...(room.profile === 'InvitationAdmins2' && s.phase().type === 'Active' ? { adminRoles: currentAdminRoles(s as unknown as AdminSession) } : {}), profile: room.profile ?? (room.invitation ? 'Invitation1' : 'FullVmls1'), join: room.join, sentRecords: room.sentRecords ?? {},
        ...(awaitingWelcome(room) && safetyWordsRequired(room) ? { joinWords: safetyWordsState(room, room.invitation?.context ?? '', derivedSafetyWords(context.vault.persona, id, room.invitation?.context ?? '')) } : {}), history: mlsHistory(room), outbox: s.outbox(), watch: s.watchList() } }),
        this.#edits(scope.ctx, scope, id, async (r, tx, session) => {
          room = r
          if (r.profile !== 'InvitationAdmins2' || !r.invitation || session.phase().type !== 'Active') return
          const group = session.groupId()
          if (!group || bytesToHex(group) !== r.invitation.groupId) return
          // A held group is still readable, but cannot become a new destination.
          try { await assertMembershipMutationAllowed(tx, scope.wasm, id, r, scope.ctx.persona, session) }
          catch (error) { if (error instanceof MlsRoomRefused) return; throw error }
          if (memberStatuses(session).some(m => m.pending || m.bindingExpiresAt <= this.now())) return
          destination = mlsDestination(r.invitation.groupId, r.binding.homeBox)
        }))
    })
  }

  /** Minimal witnessed state for one driver round. No chat plaintext. */
  driverState(context: MlsRoomContext, id: string): Promise<MlsRoomResult<MlsDriverState>> {
    context = { ...context, sessionId: id }
    return this.#using<MlsDriverState>(context, async scope => {
      let room: MlsRoomRecord
      return scope.host.step(scope.hostContext, id, s => ({ snapshot: null, value: {
        generation: String(s.generation()), phase: s.phase(), epoch: s.epoch() as bigint | null,
        binding: room.binding, join: room.join, packages: room.packages ?? [], ordering: room.ordering ?? [], outbox: s.outbox() as MlsOutbound[], watch: s.watchList() as MlsWatch[],
      } }), this.#edits(scope.ctx, scope, id, r => { room = r }))
    })
  }

  /** Fresh, exact-room confirmation for unjournalled box authentication.
   * Normal session cleanup invalidates its short-lived confirmation; this
   * separate transaction owns no engine handle and closes before signing. */
  async confirmTransport(context: MlsRoomContext, id: string, expected: { generation: string; homeBox: string; installation?: string; device?: string; credentialId?: string }): Promise<MlsRoomResult<void>> {
    const ctx = Object.freeze({ ...context.vault }), rz = context.rendezvousKey, epoch = this.#epoch, valid = context.current.bind(context)
    expected = { ...expected }
    const current = () => epoch === this.#epoch && valid() && this.vault.current(ctx)
    try {
      return await this.coordinator.transact(ctx.persona, async tx => {
        const room = await readMlsRoom(tx, id), b = room.binding
        if (room.generation !== expected.generation) throw new StaleMlsOperation()
        if (b.homeBox !== expected.homeBox || b.rendezvousKey !== rz) throw new MlsRoomRefused('wrong-box')
        if (expected.installation !== undefined && b.installation !== expected.installation) throw new MlsRoomRefused('wrong-installation')
        if (expected.device !== undefined && b.device !== expected.device || expected.credentialId !== undefined && b.credentialId !== expected.credentialId) throw new StaleMlsOperation()
        checked(await this.vault.checkRoomDevice(tx, ctx, b.device, b.credentialId))
      }, current)
    } catch (error) {
      if (error instanceof StaleMlsOperation) return { state: 'pending', reason: 'stale', refused: false }
      if (error instanceof MlsRoomRefused) return { state: 'refused', reason: error.reason }
      throw error
    }
  }

  /** Every network answer is conditional on the predecessor that authorised
   * its request. Reconcile and check inside the persona lock, never retarget a
   * delayed answer to a newer session. No box I/O in this transaction. */
  drive(context: MlsRoomContext, id: string, guard: MlsDriverGuard, command: MlsDriverCommand): Promise<MlsRoomResult<MlsRoomEffect>> {
    context = { ...context, sessionId: id }
    guard = { ...guard }; command = structuredClone(command)
    return this.#using<MlsRoomEffect>(context, async scope => {
      let room: MlsRoomRecord, deliveredPackages: string[] = [], expiredPackages = new Set<string>()
      return scope.host.step(scope.hostContext, id, s => {
        if (guard.generation !== String(s.generation())) throw new StaleMlsOperation()
        if (guard.homeBox !== room.binding.homeBox || !hex(guard.installation)) throw new MlsRoomRefused('wrong-box')
        if (command.type !== 'installation' && room.binding.installation !== null && guard.installation !== room.binding.installation) throw new MlsRoomRefused('wrong-installation')
        try {
          const at = this.now(), now = BigInt(at)
          switch (command.type) {
            case 'installation': return effect(s, ['Active', 'NeedsRecovery'].includes(s.phase().type) ? s.observeInstallation(now, hexToBytes(guard.installation)) : { snapshot: null, events: [], outbound: [] })
            case 'tick': return effect(s, s.tick(now))
            case 'prune-packages': {
              const outbox = s.outbox() as MlsOutbound[], pendingLeaves = new Set(memberStatuses(s).filter(member => member.pending).map(member => member.leafId))
              const records: Uint8Array[] = []
              for (const route of room.packages ?? []) {
                if (route.expiresAt >= at - MLS_PACKAGE_EXPIRY_SKEW_SECONDS || route.homeBox !== room.binding.homeBox || !pendingLeaves.has(route.leafId)) continue
                const welcomes = outbox.filter(outbound => outbound.destination.type === 'Welcome' &&
                  bytesToHex((outbound.destination as Extract<MlsDestination, { type: 'Welcome' }>).packageId) === route.packageId)
                if (welcomes.length !== 1 || bytesToHex(welcomes[0].mailbox) !== route.welcomeMailbox) continue
                expiredPackages.add(route.packageId); records.push(welcomes[0].recordId)
              }
              if (!records.length) return effect(s, { snapshot: null, events: [], outbound: [] })
              return effect(s, s.outboundDelivered(records))
            }
            case 'delivered':
              if (!command.records.length || command.records.some(id => !s.outbox().some((r: MlsOutbound) => bytesToHex(r.recordId) === bytesToHex(id)))) throw new StaleMlsOperation()
              deliveredPackages = s.outbox().filter((outbound: MlsOutbound) => command.records.some(record => bytesToHex(record) === bytesToHex(outbound.recordId)) && outbound.destination.type === 'Welcome')
                .map((outbound: MlsOutbound) => bytesToHex((outbound.destination as Extract<MlsDestination, { type: 'Welcome' }>).packageId))
              return effect(s, s.outboundDelivered(command.records))
            case 'deposit': return effect(s, s.depositResult(now, command.attempt, command.receipt))
            case 'confirm': return effect(s, s.confirmMember(command.packageId))
            case 'slot': return effect(s, s.slotStatus(now, command.attempt, command.status, command.receipt))
            case 'receipt':
              if (command.receipt.length !== 197 || bytesToHex(command.receipt.subarray(65, 97)) !== command.slot) throw new MlsRoomRefused('wrong-slot')
              if (!room.ordering?.some(q => q.slot === command.slot && q.attempt === command.attempt)) throw new StaleMlsOperation()
              // A failed signature/association leaves the durable query pending.
              return effect(s, s.observeReceipt(now, command.receipt))
            case 'drained': return effect(s, s.mailboxDrained(command.mailbox))
          }
        } catch (error) {
          if ((error as any)?.kind === 'engine') throw new MlsRoomRefused('engine:' + (error as any).code)
          throw error
        }
      }, this.#edits<MlsRoomEffect>(scope.ctx, scope, id, r => { room = r }, (r, s) => {
        if (command.type === 'receipt') r.ordering = r.ordering?.filter(q => q.slot !== command.slot || q.attempt !== command.attempt)
        if (deliveredPackages.length) r.packages = r.packages?.filter(route => !deliveredPackages.includes(route.packageId))
        if (command.type === 'prune-packages') r.packages = r.packages?.filter(route => !expiredPackages.has(route.packageId))
      }))
    }).finally(() => wipe(command))
  }

  rename(context: MlsRoomContext, id: string, name: string): Promise<MlsRoomResult<void>> {
    context = { ...context, sessionId: id }
    return this.#using(context, async scope => {
      if (typeof name !== 'string' || name.length < 1 || name.length > 120) throw new MlsRoomRefused('malformed')
      return scope.host.step(scope.hostContext, id, () => ({ snapshot: null, value: undefined }), this.#edits(scope.ctx, scope, id, () => undefined, r => { r.name = name }))
    })
  }

  /** Records the person's safety words decision (E4). The invitee's pending
   * join needs no invitation id; the inviter names the issued invitation. */
  decideSafetyWords(context: MlsRoomContext, id: string, decision: SafetyWordsDecision, invitationId?: string): Promise<MlsRoomResult<{ state: SafetyWordsState }>> {
    context = { ...context, sessionId: id }
    const persona = context.vault.persona
    return this.#using(context, async scope => scope.host.step(scope.hostContext, id, () => ({ snapshot: null, value: { state: decision as SafetyWordsState } }),
      this.#edits(scope.ctx, scope, id, room => {
        const key = safetyWordsKey(room, invitationId), current = derivedSafetyWords(persona, id, key)
        // "After reply, before adding": nothing counts until this page derived the words.
        if (current === undefined) throw new MlsRoomRefused('safety-words-not-ready')
        const state = safetyWordsState(room, key, current)
        if (state !== 'pending' && state !== decision) throw new MlsRoomRefused('safety-words-decided')
      }, room => {
        const key = safetyWordsKey(room, invitationId)
        recordSafetyWords(room, key, decision, derivedSafetyWords(persona, id, key))
      })))
  }

  /** Derives this side's safety words once the reply has been exchanged: the
   * transcript's nonce is revealed only in the reply (leg 4), and must open
   * the join code's commitment. Remembers the material's binding hash in
   * memory, which is what lets a decision count. Returns the phrase this
   * person says. */
  deriveSafetyWords(context: MlsRoomContext, id: string, transcript: SafetyWordsTranscript, invitationId?: string): Promise<MlsRoomResult<{ role: SafetyWordRole; say: string }>> {
    context = { ...context, sessionId: id }
    const persona = context.vault.persona
    let key = '', role: SafetyWordRole = 'inviter', words: Record<SafetyWordRole, string> | undefined, binding = ''
    return this.#using<{ role: SafetyWordRole; say: string }>(context, async scope => {
      const result = await scope.host.step(scope.hostContext, id, () => ({ snapshot: null, value: { role, say: words![role] } }),
        this.#edits(scope.ctx, scope, id, room => {
          key = safetyWordsKey(room, invitationId)
          role = awaitingWelcome(room) ? 'invitee' : 'inviter'
          if (safetyWordsState(room, key) === 'rejected') throw new MlsRoomRefused('safety-words-rejected')
          if (role === 'inviter' && !replyRecorded(persona, id, key)) throw new MlsRoomRefused('safety-words-not-ready')
          if ((role === 'invitee' ? transcript.inviteePersona : transcript.inviterPersona) !== persona) throw new MlsRoomRefused('wrong-invitation-context')
          try { words = safetyWords(transcript); binding = safetyWordsBinding(transcript) }
          catch { throw new MlsRoomRefused('safety-words-mismatch') }
        }, room => { dropStaleSafetyWords(room, key, binding) }))
      if (result.state === 'active') rememberDerivedSafetyWords(persona, id, key, binding)
      return result
    })
  }

  /** A stable caller operation makes an uncertain local send idempotent.
   * Generation-bound ids are never retargeted to a later snapshot. */
  send(context: MlsRoomContext, id: string, operation: string | typeof NEW_MLS_SEND, body: Uint8Array, allocated?: (operation: string) => void): Promise<MlsRoomResult<MlsSendEffect>> {
    context = { ...context, sessionId: id }
    body = body.slice()
    return this.#using<MlsSendEffect>(context, async scope => {
      let room: MlsRoomRecord, message: { operation: string; leaf: string; epoch: string } | undefined
      return scope.host.step(scope.hostContext, id, s => {
        if (room.binding.installation === null) throw new MlsRoomRefused('not-joined')
        if (s.updateRequired()) throw new MlsRoomRefused('update-required')
        const op = operation === NEW_MLS_SEND
          ? room.generation + ':' + bytesToHex(crypto.getRandomValues(new Uint8Array(32)))
          : operation
        if (alreadySent(room, op, body)) {
          return { snapshot: null, value: { session: id, operation: op, generation: String(s.generation()), events: [], outbound: [], outcome: { type: 'Duplicate' } } }
        }
        // A lost completion can be reconciled by this ID. Allocation
        // carries no evidence that the send or the write succeeded.
        allocated?.(op)
        message = { operation: op, leaf: bytesToHex(s.ownLeafId()), epoch: String(s.epoch()) }
        const step = effect(s, s.send(body))
        return { ...step, value: { ...step.value, operation: op } }
      }, this.#edits(scope.ctx, scope, id, async (r, tx, s) => {
        room = r
        await assertMembershipMutationAllowed(tx, scope.wasm, id, room, scope.ctx.persona, s)
      }, (r, _s, value) => {
        if (!message) return
        const { operation, leaf, epoch } = message
        appendMlsHistory(r, { id: 'sent:' + operation, direction: 'sent', leaf, epoch, body })
        rememberSentRecords(r, operation, (value.outbound ?? []).map(out => bytesToHex(out.recordId)))
      }))
    }).finally(() => body.fill(0))
  }

  /** The driver must verify the box reply, requested mailbox and receipt
   * framing before this call. Only an active result may acknowledge the box. */
  process(context: MlsRoomContext, id: string, input: { mailbox: Uint8Array; envelope: Uint8Array; receipt?: Uint8Array; homeBox: string; installation: string; generation?: string }): Promise<MlsRoomResult<MlsRoomEffect>> {
    context = { ...context, sessionId: id }
    input = { ...input, mailbox: input.mailbox.slice(), envelope: input.envelope.slice(), receipt: input.receipt?.slice() }
    return this.#using<MlsRoomEffect>(context, async scope => {
      let room: MlsRoomRecord
      return scope.host.step(scope.hostContext, id, s => {
        if (input.generation !== undefined && input.generation !== String(s.generation())) throw new StaleMlsOperation()
        if (input.homeBox !== room.binding.homeBox || !hex(input.installation)) throw new MlsRoomRefused('wrong-box')
        // E4: a pending join adopts no Welcome until the invitee confirms the words.
        if (awaitingWelcome(room)) requireSafetyWords(room, room.invitation?.context ?? '', derivedSafetyWords(context.vault.persona, id, room.invitation?.context ?? ''))
        if (room.binding.installation !== null && input.installation !== room.binding.installation) return effect(s, s.observeInstallation(BigInt(this.now()), hexToBytes(input.installation)), { ack: { type: 'Keep' } })
        const processed = s.process(BigInt(this.now()), input.mailbox, input.envelope, input.receipt,
          room.binding.installation === null ? { homeBox: hexToBytes(input.homeBox), installation: hexToBytes(input.installation) } : undefined)
        if (s.installation() !== null && bytesToHex(s.homeBox()) !== room.binding.homeBox) throw new MlsRoomRefused('wrong-box')
        if (processed.step.events.some((e: any) => e.type === 'Message') && (!processed.step.snapshot || processed.outcome.type !== 'Accepted')) throw new Error('Unwitnessed MLS message')
        return effect(s, processed.step, { ack: processed.ack, outcome: processed.outcome })
      }, this.#edits<MlsRoomEffect>(scope.ctx, scope, id, r => { room = r }, (r, s, value) => {
        if (value.outcome?.type === 'Accepted') {
          const members = memberStatuses(s)
          const accepted = value.events.filter(event => event.type === 'CommitAccepted' && event.kind === 'Add')
          if (accepted.length > 1) throw new InvalidPersonaRecord('Ambiguous Add commit acceptance')
          const own = accepted[0]
          const ownCandidates = own ? (r.pendingAdds ?? []).filter(candidate => !candidate.readback && BigInt(candidate.proposal.epoch) + 1n === BigInt(own.epoch)) : []
          if (own && (!ownCandidates.length || new Set(ownCandidates.map(candidate => candidate.proposal.recordId)).size !== 1)) throw new InvalidPersonaRecord('Accepted Add has no unique authenticated candidate proposal')
          for (const candidate of r.pendingAdds ?? []) {
            if (candidate.readback) continue
            const member = members.find(item => item.leafId === candidate.route.leafId)
            if (!member) continue // Absence or proposal loss never clears this record.
            if (!mlsPendingAddMatches(candidate, member)) throw new InvalidPersonaRecord('Pending Add readback binding differs')
            const added = value.events.find(event => event.type === 'MemberAdded' && bytesToHex(event.member.leafId) === candidate.route.leafId)
            if (added && (bytesToHex(added.member.identity) !== candidate.identity || bytesToHex(added.member.device) !== candidate.device)) throw new InvalidPersonaRecord('Pending Add event binding differs')
            if (added && !candidate.readback) candidate.readback = { kind: ownCandidates.includes(candidate) ? 'proposal-committed' : 'current-observed',
              generation: String(s.generation()), envelopeHash: bytesToHex(sha256(input.envelope)) }
          }
          if (ownCandidates.some(candidate => candidate.readback?.kind !== 'proposal-committed')) throw new InvalidPersonaRecord('Accepted Add candidate set is incomplete')
        }
        if (r.binding.installation === null && s.installation() !== null) {
          if (!value.events.some(e => e.type === 'Joined') || value.outcome?.type !== 'Accepted') throw new InvalidPersonaRecord('Unwitnessed Welcome binding')
          r.binding.installation = bytesToHex(s.installation())
        }
        for (const event of value.events) if (event.type === 'Message') appendMlsHistory(r, {
          id: 'received:' + bytesToHex(sha256(input.envelope)), direction: 'received', leaf: bytesToHex(event.sender.leafId), epoch: String(event.epoch), body: event.body,
        })
      }))
    }).finally(() => { input.mailbox.fill(0); input.envelope.fill(0); input.receipt?.fill(0) })
  }
}

function wipe(value: unknown): void {
  if (value instanceof Uint8Array) value.fill(0)
  else if (value && typeof value === 'object') for (const v of Object.values(value)) wipe(v)
}

export interface MlsDriverGuard { generation: string; homeBox: string; installation: string }
export type MlsDriverCommand =
  | { type: 'installation' | 'tick' | 'prune-packages' }
  | { type: 'delivered'; records: Uint8Array[] }
  | { type: 'deposit'; attempt: number; receipt: Uint8Array }
  | { type: 'confirm'; packageId: Uint8Array }
  | { type: 'slot'; attempt: number; status: 'Expired' | 'Void'; receipt: Uint8Array }
  | { type: 'receipt'; slot: string; attempt: number; receipt: Uint8Array }
  | { type: 'drained'; mailbox: Uint8Array }
export type MlsDestination =
  | { type: 'Leaf'; leafId: Uint8Array; homeBox: Uint8Array }
  | { type: 'CommitSlot'; homeBox: Uint8Array; epoch: bigint; attempt: number }
  | { type: 'ForkEvidence'; homeBox: Uint8Array; expiresAt: bigint }
  | { type: 'Introduction'; peerRz: Uint8Array }
  | { type: 'InvitationOob'; contextCommitment: Uint8Array }
  | { type: 'InvitationMailbox'; node: Uint8Array; contextCommitment: Uint8Array }
  | { type: 'Welcome'; packageId: Uint8Array }
export interface MlsOutbound { recordId: Uint8Array; mailbox: Uint8Array; envelope: Uint8Array; destination: MlsDestination }
export interface MlsWatch { mailbox: Uint8Array; homeBox: Uint8Array | null; kind: { type: 'OwnLeaf' | 'RetainedLeaf' | 'ForkEvidence' | 'Welcome' } | { type: 'CommitSlot'; epoch: bigint; attempt: number } }
export interface MlsDriverState { generation: string; phase: { type: string; reason?: string }; epoch: bigint | null; binding: MlsRoomRecord['binding']; join?: MlsRoomRecord['join']; packages: MlsPackageRoute[]; ordering: { slot: string; attempt: number }[]; outbox: MlsOutbound[]; watch: MlsWatch[] }
