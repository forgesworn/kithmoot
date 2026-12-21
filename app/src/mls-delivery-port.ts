import { bytesToHex } from '@noble/hashes/utils.js'
import type { DeliveryPort, DerivedWordsReading, DeviceReading, GroupReading, PortResult, RenewReading, RoundReading, SendReading, WordsReading } from './mls-delivery-driver.js'
import type { SafetyWordsTranscript } from './mls-safety-words.js'
import type { BrowserMlsRoomDevelopmentOwner } from './mls-room-development-owner.js'
import type { MlsMemberStatus } from './mls-room-operations.js'
import { MAX_ROOM_HISTORY_BYTES, MAX_ROOM_MESSAGES, type MlsHistoryEntry } from './mls-room-store.js'
import type { VaultRefusal } from './mls-vault.js'

type Owner = Pick<BrowserMlsRoomDevelopmentOwner, 'deliveryDevice' | 'deliverySnapshots' | 'deliveryRound' | 'deliverySend' | 'deliveryRenew' | 'deliveryDecideWords' | 'deliveryDeriveWords' | 'invitation' | 'pause'>
type Foreground<T> = { state: 'done'; value: T } | { state: 'busy' } | { state: 'interrupted' }

/** The witnessed `rooms.read` value the owner returns for each saved room. */
export interface MlsRoomReadValue {
  name: string; session: string; destination?: string; phase: { type: string; reason?: string }; updateRequired: boolean
  members: MlsMemberStatus[]; adminRoles?: { adminLeafIds: string[]; ownIsAdmin: boolean }; profile: string
  history: MlsHistoryEntry[]; outbox: { recordId: Uint8Array }[]
  /** The invitee's pending join and its safety words decision (E4). */
  join?: { expiresAt: number }; joinWords?: 'pending' | 'confirmed' | 'rejected'
  /** Per own send operation: record id prefixes it fanned out (persisted). */
  sentRecords?: Record<string, string[]>
}

const text = new TextDecoder('utf-8', { fatal: false })

export function deviceReading(answer: { ok: true; credentialExpiresAt: number } | { ok: false; refusal: VaultRefusal; signerCapable: boolean }): DeviceReading {
  if (answer.ok) return { state: 'ready', credentialExpiresAt: answer.credentialExpiresAt }
  switch (answer.refusal) {
    case 'expired': return { state: 'expired' }
    case 'restore-fenced': return { state: 'fenced', reason: 'state-loss' }
    case 'revoked': case 'witness-pending': case 'replay': return { state: 'fenced', reason: 'unverifiable' }
    default: return answer.signerCapable ? { state: 'not-set-up' } : { state: 'unsupported-signer' }
  }
}

/** Only the Admin2 product profile becomes a Private group. Chat bodies are
 * decoded here and nowhere else; a body that is not text shows replaced
 * characters rather than being dropped, so ids stay one-to-one. */
export function groupReading(read: MlsRoomReadValue): GroupReading | undefined {
  if (read.profile !== 'InvitationAdmins2') return undefined
  // A rejected safety words comparison abandoned this pending join.
  if (read.joinWords === 'rejected') return undefined
  const own = read.members.find(member => member.own)
  const admins = new Set(read.adminRoles?.adminLeafIds ?? [])
  const bytes = read.history.reduce((total, entry) => total + entry.body.byteLength, 0)
  return {
    session: read.session, name: read.name, ...(read.destination ? { destination: read.destination } : {}), phase: read.phase.type, ...(read.phase.reason ? { phaseReason: read.phase.reason } : {}),
    isAdmin: read.adminRoles?.ownIsAdmin === true,
    // The box keeper is not part of the room state; see the E10 handover (Q2).
    isKeeperDevice: false,
    bindingExpiresAt: own?.bindingExpiresAt ?? 0,
    updateRequired: read.updateRequired === true,
    // The compromised-device hold refuses sends; the refusal reaches the UI
    // through send(). It is not readable here without the membership journal.
    compromisedHold: false,
    members: read.members.map(member => ({ leafId: member.leafId, identity: member.identity, own: member.own, pending: member.pending, admin: admins.has(member.leafId) })),
    history: read.history.map(entry => {
      const records = entry.direction === 'sent' ? read.sentRecords?.[entry.id.slice('sent:'.length)] : undefined
      return { id: entry.id, direction: entry.direction, leaf: entry.leaf, text: text.decode(entry.body), ...(records ? { records: [...records] } : {}) }
    }),
    historyLimited: read.history.length >= MAX_ROOM_MESSAGES || bytes >= MAX_ROOM_HISTORY_BYTES * 0.9,
    outbox: read.outbox.map(record => bytesToHex(record.recordId)),
    ...(read.join && read.phase.type === 'PendingJoin' ? { join: { expiresAt: read.join.expiresAt, words: read.joinWords === 'pending' ? 'pending' as const : 'confirmed' as const } } : {}),
  }
}

export function wordsReading(result: { state: 'confirmed' | 'rejected' | 'pending' } | { state: 'refused'; reason: string }): WordsReading {
  if (result.state === 'confirmed' || result.state === 'rejected') return { state: result.state }
  if (result.state === 'refused') return { state: 'refused', reason: result.reason === 'invitation-absent' || result.reason === 'wrong-profile' ? 'unknown-invitation'
    : result.reason === 'safety-words-decided' ? 'already-decided' : result.reason === 'safety-words-not-ready' ? 'not-ready' : 'refused' }
  return { state: 'refused', reason: 'refused' }
}

const sendRefusal = (reason: string): Extract<SendReading, { state: 'refused' }>['reason'] =>
  reason === 'update-required' ? 'update-required'
    : /compromis|hold/.test(reason) ? 'compromised-hold'
      : reason === 'expired' ? 'credential-expired' : 'refused'

const INTERRUPTED = Symbol('interrupted')
async function guarded<T, U>(work: () => Promise<Foreground<T>>, map: (value: T) => U | typeof INTERRUPTED): Promise<PortResult<U>> {
  let answer: Foreground<T>
  try { answer = await work() } catch { return { state: 'interrupted' } }
  if (answer.state !== 'done') return answer
  const value = map(answer.value)
  return value === INTERRUPTED ? { state: 'interrupted' } : { state: 'done', value }
}

/** Production DeliveryPort over the room owner. Every call is one owner
 * foreground operation with the owner's own account, generation, switch,
 * quiet-mode and visibility fences. */
export class OwnerDeliveryPort implements DeliveryPort {
  constructor(private readonly owner: Owner) {}
  invitation(...args: Parameters<Owner['invitation']>) { return this.owner.invitation(...args) }
  device(): Promise<PortResult<DeviceReading>> {
    return guarded(() => this.owner.deliveryDevice(), deviceReading)
  }
  groups(): Promise<PortResult<GroupReading[]>> {
    return guarded(() => this.owner.deliverySnapshots(), result => result.state !== 'active' ? INTERRUPTED
      : (result.value as unknown as MlsRoomReadValue[]).map(groupReading).filter((g): g is GroupReading => !!g))
  }
  round(session: string): Promise<PortResult<RoundReading>> {
    return guarded(() => this.owner.deliveryRound(session), reading => reading)
  }
  send(session: string, body: string, allocated?: (operation: string) => void): Promise<PortResult<SendReading>> {
    return guarded(() => this.owner.deliverySend(session, body, allocated), (result): SendReading | typeof INTERRUPTED => {
      if (result.state === 'active') return { state: 'sent', operation: result.value.operation, records: result.value.records }
      if (result.state === 'refused') return { state: 'refused', reason: sendRefusal(result.reason) }
      return INTERRUPTED
    })
  }
  renew(session: string, interactive: boolean): Promise<PortResult<RenewReading>> {
    return guarded(() => this.owner.deliveryRenew(session, interactive), result => result as RenewReading)
  }
  decideWords(session: string, decision: 'confirmed' | 'rejected', invitationId?: string): Promise<PortResult<WordsReading>> {
    return guarded(() => this.owner.deliveryDecideWords(session, decision, invitationId), result => wordsReading(result))
  }
  deriveWords(session: string, transcript: SafetyWordsTranscript, invitationId?: string): Promise<PortResult<DerivedWordsReading>> {
    return guarded(() => this.owner.deliveryDeriveWords(session, transcript, invitationId), (result): DerivedWordsReading => result.state === 'ready'
      ? { state: 'ready', say: result.say }
      : { state: 'refused', reason: result.reason === 'safety-words-mismatch' ? 'mismatch' : result.reason === 'safety-words-rejected' ? 'rejected'
        : result.reason === 'invitation-absent' || result.reason === 'wrong-profile' ? 'unknown-invitation' : 'refused' })
  }
  invalidate(): Promise<void> { return this.owner.pause() }
}
