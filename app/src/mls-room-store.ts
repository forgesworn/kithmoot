import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { base64 } from '@scure/base'
import { InvalidPersonaRecord, type PersonaReader, type PersonaTransaction } from './mls-persona-coordinator.js'
import { validateMlsPendingAdd, type MlsPendingAdd } from './mls-pending-add.js'

export const MAX_ROOM_HISTORY_BYTES = 1024 * 1024
export const MAX_ROOM_MESSAGES = 512
const INDEX = bytesToHex(new TextEncoder().encode('kithmoot.mls-rooms.v1'))
const prefix = bytesToHex(new TextEncoder().encode('kithmoot.mls-room.v1:'))
const hex = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}(?![\s\S])/.test(v)
const uint = (v: unknown): v is string => typeof v === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(v) && BigInt(v) <= 0x7fffffffffffffffn
const keys = (v: object, expected: string) => Object.keys(v).sort().join(',') === expected
export interface MlsRoomBinding { device: string; credentialId: string; rendezvousKey: string; homeBox: string; installation: string | null }
export interface MlsJoinCeremony { operation: string; adderRz: string; introductionBox: string; counter: string; expiresAt: number }
export interface MlsPackageRoute { packageId: string; welcomeMailbox: string; homeBox: string; leafId: string; expiresAt: number }
export interface MlsHistoryEntry { id: string; direction: 'sent' | 'received'; leaf: string; epoch: string; body: Uint8Array }
interface StoredMessage extends Omit<MlsHistoryEntry, 'body'> { body: string }
export interface MlsRoomRecord {
  version: 1; profile?: 'Invitation1' | 'InvitationAdmins2'; session: string; generation: string; name: string; binding: MlsRoomBinding; history: StoredMessage[]
  invitation?: { groupId: string; groupInstallation: string; hostInstallation: string; localAnchor: string; adminSetCommitment?: string; context?: string; issued?: string[] }
  // Older send ids have no generation. Keep every one of those receipts.
  sentReceipts?: Record<string, string>
  // A send bound to an earlier snapshot cannot be executed again, even
  // after its exact duplicate response has rolled out of this window.
  recentSends?: Record<string, string>
  keeper?: string
  ordering?: { slot: string; attempt: number }[]
  join?: MlsJoinCeremony
  /** Admin2 safety words (E4), decided by the person after the reply leg.
   * Inviter: keyed by issued invitation id. Invitee: keyed by the invitation
   * context commitment of its pending join. A confirmation names the hash of
   * the material its words were derived from. See mls-safety-words-gate.ts. */
  safetyWords?: Record<string, 'rejected' | `confirmed:${string}`>
  /** Per own send (operation id): the first 16 hex digits of each record id
   * it fanned out. A Leaf record leaves the engine outbox only through the
   * delivered step, which the message driver takes only after the box's
   * matching echo, so records no longer in the outbox were delivered to the
   * home box. Lets delivery evidence survive a restart. */
  sentRecords?: Record<string, string[]>
  packages?: MlsPackageRoute[]
  pendingAdds?: MlsPendingAdd[]
}
export class MlsRoomRefused extends Error { constructor(readonly reason: string) { super(reason) } }
const invalid = (): never => { throw new InvalidPersonaRecord('Invalid MLS room record') }

// The older hex map can already be close to the 8 MiB object limit.
// Pack each fixed-size pair losslessly, without changing the digests.
const PACK_AFTER = 4096
function packLegacy(r: MlsRoomRecord) {
  if (!r.sentReceipts || Object.keys(r.sentReceipts).length <= PACK_AFTER) return r
  const { sentReceipts, history, ...rest } = r
  // A nearly full predecessor can have short bodies and 62,316 legacy
  // operations. Make room for 512 full bodies and their delivery evidence.
  // This representation is only used inside the sealed large-room record.
  const historyBase64 = history.map(m => {
    const bytes = hexToBytes(m.body)
    try { return { ...m, body: base64.encode(bytes) } } finally { bytes.fill(0) }
  })
  const packedSendReceipts = Object.entries(sentReceipts).map(([op, digest]) => {
    const pair = hexToBytes(op + digest)
    try { return base64.encode(pair) } finally { pair.fill(0) }
  })
  return { ...rest, packedSendReceipts, historyBase64 }
}
function unpackLegacy(r: MlsRoomRecord & { packedSendReceipts?: unknown; historyBase64?: unknown }) {
  const entries = r?.packedSendReceipts
  if (entries === undefined) return
  if (r.sentReceipts !== undefined || !Array.isArray(entries) || entries.length <= PACK_AFTER) return invalid()
  // Older packed rooms have the original hex history. Require exactly one
  // encoding and validate the decoded record with the ordinary room checks.
  if (r.historyBase64 !== undefined) {
    const messages = r.historyBase64
    if (r.history !== undefined || !Array.isArray(messages) || messages.length > MAX_ROOM_MESSAGES) return invalid()
    let remaining = MAX_ROOM_HISTORY_BYTES
    r.history = messages.map(m => {
      if (!m || typeof m.body !== 'string' || m.body.length > 4 * Math.ceil(remaining / 3)) return invalid()
      const bytes = base64.decode(m.body)
      try {
        if (bytes.length > remaining || base64.encode(bytes) !== m.body) return invalid()
        remaining -= bytes.length
        return { ...m, body: bytesToHex(bytes) }
      } finally { bytes.fill(0) }
    })
    delete r.historyBase64
  }
  const receipts: Record<string, string> = {}
  for (const entry of entries) {
    if (typeof entry !== 'string' || entry.length !== 88) invalid()
    const pair = base64.decode(entry)
    try {
      if (pair.length !== 64 || base64.encode(pair) !== entry) invalid()
      const op = bytesToHex(pair.subarray(0, 32))
      if (Object.hasOwn(receipts, op)) invalid()
      receipts[op] = bytesToHex(pair.subarray(32))
    } finally { pair.fill(0) }
  }
  delete r.packedSendReceipts
  r.sentReceipts = receipts
}

function sendGeneration(operation: string): string | undefined {
  if (typeof operation !== 'string') throw new MlsRoomRefused('malformed')
  if (operation.length === 64 && hex(operation)) return undefined
  const [generation, nonce, extra] = operation.split(':', 3)
  if (!uint(generation) || generation === '0' || !hex(nonce) || extra !== undefined) throw new MlsRoomRefused('malformed')
  return generation
}

/** These helpers perform local edits only, inside an already-held persona
 * transaction. The coordinator witnesses the room and engine snapshot as one
 * candidate. There is no independent, plaintext room database. */
export async function readMlsRoom(tx: PersonaReader, id: string): Promise<MlsRoomRecord> {
  if (!hex(id)) throw new MlsRoomRefused('malformed')
  const bytes = await tx.readVault(prefix + id)
  if (!bytes) return invalid()
  try {
    const r = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    unpackLegacy(r)
    validate(r, id)
    return r
  } catch (error) { if (error instanceof InvalidPersonaRecord) throw error; return invalid() }
  finally { bytes.fill(0) }
}
function validate(r: MlsRoomRecord, id: string): void {
  if (!r || typeof r !== 'object' || !keys(r, ['binding', 'generation', 'history', ...(r.join ? ['join'] : []), ...(r.invitation ? ['invitation'] : []), ...(r.keeper ? ['keeper'] : []), 'name', ...(r.profile ? ['profile'] : []), ...(r.ordering ? ['ordering'] : []), ...(r.packages ? ['packages'] : []), ...(r.pendingAdds ? ['pendingAdds'] : []), ...(r.safetyWords ? ['safetyWords'] : []), ...(r.sentRecords ? ['sentRecords'] : []), ...(r.sentReceipts !== undefined ? ['sentReceipts'] : []), ...(r.recentSends !== undefined ? ['recentSends'] : []), 'session', 'version'].sort().join(',')) || r.version !== 1 || r.session !== id || !uint(r.generation) || r.generation === '0' ||
    typeof r.name !== 'string' || r.name.length < 1 || r.name.length > 120 || !r.binding || !keys(r.binding, 'credentialId,device,homeBox,installation,rendezvousKey') ||
    ![r.binding.device, r.binding.credentialId, r.binding.rendezvousKey, r.binding.homeBox].every(hex) ||
    !(hex(r.binding.installation) || r.binding.installation === null && r.join) || r.keeper !== undefined && !hex(r.keeper) || !Array.isArray(r.history) || r.history.length > MAX_ROOM_MESSAGES) invalid()
  if (r.profile !== undefined && !['Invitation1', 'InvitationAdmins2'].includes(r.profile) || r.profile && !r.invitation || r.profile === 'InvitationAdmins2' && !hex(r.invitation?.adminSetCommitment)) invalid()
  if (r.invitation && (!keys(r.invitation, ['groupId', 'groupInstallation', 'hostInstallation', 'localAnchor', ...(r.invitation.adminSetCommitment ? ['adminSetCommitment'] : []), ...(r.invitation.context ? ['context'] : []), ...(r.invitation.issued ? ['issued'] : [])].sort().join(',')) || ![r.invitation.groupId, r.invitation.groupInstallation, r.invitation.hostInstallation, r.invitation.localAnchor].every(hex) || r.invitation.context !== undefined && !hex(r.invitation.context))) invalid()
  if (r.invitation?.adminSetCommitment !== undefined && (r.profile !== 'InvitationAdmins2' || !hex(r.invitation.adminSetCommitment))) invalid()
  if (r.invitation?.issued && (!Array.isArray(r.invitation.issued) || r.invitation.issued.length > 64 || !r.invitation.issued.every(hex) || new Set(r.invitation.issued).size !== r.invitation.issued.length)) invalid()
  if (r.join && (!keys(r.join, 'adderRz,counter,expiresAt,introductionBox,operation') || !hex(r.join.operation) || !hex(r.join.adderRz) || !hex(r.join.introductionBox) || !uint(r.join.counter) || !Number.isSafeInteger(r.join.expiresAt) || r.join.expiresAt < 0)) invalid()
  if (r.safetyWords && (typeof r.safetyWords !== 'object' || Array.isArray(r.safetyWords) || r.profile !== 'InvitationAdmins2' || Object.keys(r.safetyWords).length > 64 ||
    Object.entries(r.safetyWords).some(([key, value]) => !hex(key) || value !== 'rejected' && !/^confirmed:[0-9a-f]{64}$/.test(value)))) invalid()
  if (r.ordering && (!Array.isArray(r.ordering) || r.ordering.length > 1024 || r.ordering.some(q => !q || !keys(q, 'attempt,slot') || !hex(q.slot) || !Number.isInteger(q.attempt) || q.attempt < 0 || q.attempt > 0xffffffff) || new Set(r.ordering.map(q => `${q.slot}:${q.attempt}`)).size !== r.ordering.length)) invalid()
  if (r.packages && (!Array.isArray(r.packages) || r.packages.length > 64 || r.packages.some(p => !p || !keys(p, 'expiresAt,homeBox,leafId,packageId,welcomeMailbox') ||
      !hex(p.packageId) || !hex(p.welcomeMailbox) || !hex(p.homeBox) || !hex(p.leafId) || !Number.isSafeInteger(p.expiresAt) || p.expiresAt < 0) ||
      new Set(r.packages.map(p => p.packageId)).size !== r.packages.length || new Set(r.packages.map(p => p.welcomeMailbox)).size !== r.packages.length)) invalid()
  if (r.pendingAdds) {
    if (!Array.isArray(r.pendingAdds) || r.pendingAdds.length > 64 || new Set(r.pendingAdds.map(item => item?.route?.leafId)).size !== r.pendingAdds.length ||
        new Set(r.pendingAdds.map(item => item?.route?.packageId)).size !== r.pendingAdds.length || new Set(r.pendingAdds.map(item => item?.route?.welcomeMailbox)).size !== r.pendingAdds.length) invalid()
    for (const candidate of r.pendingAdds) {
      validateMlsPendingAdd(candidate)
      if (candidate.route.homeBox !== r.binding.homeBox || BigInt(candidate.proposal.generation) > BigInt(r.generation) || candidate.readback && BigInt(candidate.readback.generation) > BigInt(r.generation)) invalid()
    }
  }
  let total = 0
  const ids = new Set<string>()
  const generations = new Set<string>()
  const committed = (operation: string) => {
    let generation: string | undefined
    try { generation = sendGeneration(operation) } catch { return invalid() }
    if (generation === undefined || BigInt(generation) >= BigInt(r.generation) || generations.has(generation)) return invalid()
    generations.add(generation)
  }
  for (const m of r.history) {
    if (!m || !keys(m, 'body,direction,epoch,id,leaf') || typeof m.id !== 'string' ||
      !['sent', 'received'].includes(m.direction) || !m.id.startsWith(m.direction + ':') || !hex(m.leaf) || !uint(m.epoch) ||
      typeof m.body !== 'string' || m.body.length % 2 !== 0 || /[^0-9a-f]/.test(m.body) || ids.has(m.id)) invalid()
    const op = m.id.slice(m.direction.length + 1)
    if (!hex(op)) {
      if (m.direction !== 'sent') invalid()
      committed(op)
    }
    ids.add(m.id); total += m.body.length / 2
  }
  // Legacy records may still refer to an evicted body. New operation
  // keys must match a retained and validated outgoing message exactly.
  if (r.sentRecords && (typeof r.sentRecords !== 'object' || Array.isArray(r.sentRecords) || Object.keys(r.sentRecords).length > 1024 ||
    Object.entries(r.sentRecords).some(([operation, records]) => (!hex(operation) && !ids.has('sent:' + operation)) || !Array.isArray(records) || records.length > 256 || records.some(record => typeof record !== 'string' || !/^[0-9a-f]{16}$/.test(record))))) invalid()
  if (total > MAX_ROOM_HISTORY_BYTES) invalid()
  if (r.sentReceipts !== undefined) {
    if (!r.sentReceipts || typeof r.sentReceipts !== 'object' || Array.isArray(r.sentReceipts)) invalid()
    for (const [operation, digest] of Object.entries(r.sentReceipts)) {
      if (!hex(operation) || !hex(digest) || ids.has('sent:' + operation)) invalid()
    }
  }
  if (r.recentSends !== undefined) {
    if (!r.recentSends || typeof r.recentSends !== 'object' || Array.isArray(r.recentSends) || Object.keys(r.recentSends).length > MAX_ROOM_MESSAGES) invalid()
    for (const [operation, digest] of Object.entries(r.recentSends)) {
      if (!hex(digest)) invalid()
      committed(operation)
    }
  }
}
export async function saveMlsRoom(tx: PersonaTransaction, room: MlsRoomRecord): Promise<void> {
  validate(room, room.session)
  const bytes = new TextEncoder().encode(JSON.stringify(packLegacy(room)))
  try { await tx.putVault(prefix + room.session, bytes) } finally { bytes.fill(0) }
}
export async function createMlsRoom(tx: PersonaTransaction, room: MlsRoomRecord): Promise<void> {
  const ids = await mlsRoomIds(tx)
  if (ids.includes(room.session)) throw new MlsRoomRefused('room-exists')
  // 60 room records + the index, typed vault and session-id ledger fit the
  // persona's 64-record bound. The sealed-container byte quota also applies.
  if (ids.length >= 60) throw new MlsRoomRefused('room-limit')
  await saveMlsRoom(tx, room)
  const bytes = new TextEncoder().encode(JSON.stringify([...ids, room.session]))
  try { await tx.putVault(INDEX, bytes) } finally { bytes.fill(0) }
}
export async function mlsRoomIds(tx: PersonaReader): Promise<string[]> {
  const bytes = await tx.readVault(INDEX)
  if (!bytes) return []
  try {
    const ids = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (!Array.isArray(ids) || ids.length > 60 || !ids.every(hex) || new Set(ids).size !== ids.length) return invalid()
    return ids
  } catch { return invalid() } finally { bytes.fill(0) }
}
// Preserve the original byte encoding for legacy operations.
function receipt(operation: string, body: Uint8Array): string {
  const key = hex(operation) ? hexToBytes(operation) : new TextEncoder().encode(operation)
  return bytesToHex(sha256.create().update(key).update(body).digest())
}
function rememberSend(room: MlsRoomRecord, operation: string, body: Uint8Array): void {
  if (hex(operation)) {
    (room.sentReceipts ??= {})[operation] = receipt(operation, body)
    return
  }
  const recent = room.recentSends ??= {}
  const keys = Object.keys(recent)
  if (keys.length >= MAX_ROOM_MESSAGES) delete recent[keys[0]]
  recent[operation] = receipt(operation, body)
}
export function alreadySent(room: MlsRoomRecord, operation: string, body: Uint8Array): boolean {
  const generation = sendGeneration(operation)
  const digest = (generation === undefined ? room.sentReceipts : room.recentSends)?.[operation]
  if (digest !== undefined) {
    if (digest !== receipt(operation, body)) throw new MlsRoomRefused('replay')
    return true
  }
  const previous = room.history.find(m => m.id === 'sent:' + operation)
  if (!previous) {
    if (generation !== undefined && generation !== room.generation) throw new MlsRoomRefused('stale-send')
    return false
  }
  if (previous.body !== bytesToHex(body)) throw new MlsRoomRefused('replay')
  return true
}

export function appendMlsHistory(room: MlsRoomRecord, message: MlsHistoryEntry): void {
  const old = room.history.find(m => m.id === message.id)
  if (old) {
    if (old.body !== bytesToHex(message.body) || old.direction !== message.direction || old.leaf !== message.leaf || old.epoch !== message.epoch) throw new MlsRoomRefused('replay')
    return
  }
  const operation = message.id.slice('sent:'.length)
  if (message.direction === 'sent' && alreadySent(room, operation, message.body)) return
  const size = message.body.length
  if (size > MAX_ROOM_HISTORY_BYTES) {
    // Never discard the window to accommodate an entry that cannot fit.
    if (message.direction === 'sent') rememberSend(room, operation, message.body)
    return
  }
  let bytes = room.history.reduce((n, m) => n + m.body.length / 2, size)
  let remove = 0
  while (room.history.length - remove >= MAX_ROOM_MESSAGES || bytes > MAX_ROOM_HISTORY_BYTES) {
    const first = room.history[remove++]
    bytes -= first.body.length / 2
    if (first.direction === 'sent') {
      const op = first.id.slice('sent:'.length), previous = hexToBytes(first.body)
      try { rememberSend(room, op, previous) } finally { previous.fill(0) }
      if (room.sentRecords) delete room.sentRecords[op]
    }
  }
  if (remove) room.history.splice(0, remove)
  room.history.push({ ...message, body: bytesToHex(message.body) })
}
export const sentRecordPrefix = (recordId: string) => recordId.slice(0, 16)
/** Remembers which records a send fanned out, and forgets sends no longer in history. */
export function rememberSentRecords(room: MlsRoomRecord, operation: string, recordIds: readonly string[]): void {
  const kept = new Set(room.history.filter(m => m.direction === 'sent').map(m => m.id.slice('sent:'.length)))
  const records: Record<string, string[]> = {}
  for (const [op, list] of Object.entries(room.sentRecords ?? {})) if (kept.has(op)) records[op] = list
  if (kept.has(operation) && !records[operation]) records[operation] = recordIds.slice(0, 256).map(sentRecordPrefix)
  if (Object.keys(records).length) room.sentRecords = records; else delete room.sentRecords
}
export function mlsHistory(room: MlsRoomRecord): MlsHistoryEntry[] { return room.history.map(m => ({ ...m, body: hexToBytes(m.body) })) }

/** Save once-raised ordering work alongside the snapshot that raised it. */
export function rememberMlsOrdering(room: MlsRoomRecord, events: readonly any[]): void {
  for (const e of events) if (e.type === 'OrderingUnconfirmed') {
    const slot = bytesToHex(e.slot), attempt = e.attempt
    room.ordering ??= []
    if (!room.ordering.some(q => q.slot === slot && q.attempt === attempt)) {
      if (room.ordering.length >= 1024) throw new MlsRoomRefused('ordering-full')
      room.ordering.push({ slot, attempt })
    }
  }
}
