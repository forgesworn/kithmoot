import { schnorr } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils'
import type { ChatMessage } from './chat.js'
import { isNoiseGateThreshold } from './noise-gate.js'

export const CALL_STUDIO_CHANNEL = 'call-studio'
export const CALL_STUDIO_LABELS = ['kithmoot/v1/call-studio-roles'] as const
export const STUDIO_ROLES = ['admin', 'moderator', 'host', 'co-host'] as const
export type StudioRole = typeof STUDIO_ROLES[number]
export const STUDIO_SCENES = ['Gallery', 'Speaker', 'Screen share'] as const
export const STUDIO_LAYOUTS = ['gallery', 'speaker', 'screen-camera'] as const

export const MIX_CONTROLS = {
  gain: { label: 'Gain', min: -24, max: 12, initial: 0, unit: 'dB' },
  gate: { label: 'Noise gate', min: -71, max: -20, initial: -71, unit: 'dBFS' },
  low: { label: 'Low EQ', min: -12, max: 12, initial: 0, unit: 'dB' },
  mid: { label: 'Mid EQ', min: -12, max: 12, initial: 0, unit: 'dB' },
  high: { label: 'High EQ', min: -12, max: 12, initial: 0, unit: 'dB' },
  compressor: { label: 'Compressor threshold', min: -48, max: 0, initial: 0, unit: 'dBFS' },
  mute: { label: 'Mute in mix', min: 0, max: 1, initial: 0, unit: '' },
  scene: { label: 'Programme scene', min: 0, max: 2, initial: 0, unit: '' },
} as const
export type MixControl = keyof typeof MIX_CONTROLS
export type StudioSource = 'room' | `${string}:mic` | `${string}:screen-audio`

interface Scope { call: string; epoch: number }
interface StudioPolicy extends Scope {
  op: 'studio-roles'
  owner: string
  revision: number
  roles: Array<[string, StudioRole]>
  sig: string
}
interface MixChange extends Scope {
  op: 'studio-mix'
  moderated: boolean
  roleRevision: number
  source: StudioSource
  control: MixControl
  value: number
}
interface SeatResponse extends Scope {
  op: 'studio-seat'
  join: string
  offered: number
  action: 'accept' | 'decline' | 'leave'
}
interface StageRequest extends Scope {
  op: 'studio-stage'
  meetingVersion: number
  participant: string
  speaking: boolean
}
interface RoleRequest extends Scope {
  op: 'studio-role-request'
  revision: number
  participant: string
  role: Exclude<StudioRole, 'admin'> | null
}
export type StudioMessage = StudioPolicy | MixChange | SeatResponse | StageRequest | RoleRequest
export type StudioMode = 'open' | 'moderated'

const PUBKEY = /^[0-9a-f]{64}$/
const CALL = /^[0-9a-f]{32}$/
const ROOM_ROLE_SCOPE = '0'.repeat(32)
const SOURCE = /^[0-9a-f]{64}:(?:mic|screen-audio)$/
const MAX_ROLES = 20

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function role(value: unknown): value is StudioRole {
  return STUDIO_ROLES.some(role => value === role)
}

export function studioControls(source: StudioSource): MixControl[] {
  return source === 'room'
    ? ['gain', 'gate', 'low', 'mid', 'high', 'compressor', 'mute', 'scene']
    : ['gain', 'gate', 'low', 'mid', 'high', 'compressor', 'mute']
}

export function studioMessage(text: string): StudioMessage | undefined {
  // The encrypted chat layer bounds the log as well as each item.
  if (text.length > 4096) return undefined
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined }
  if (!value || typeof value !== 'object') return undefined
  const m = value as Record<string, unknown>
  if (typeof m.call !== 'string' || !CALL.test(m.call) || !integer(m.epoch)) return undefined
  if (m.op === 'studio-roles' && m.call === ROOM_ROLE_SCOPE && Object.keys(m).length === 7 && integer(m.revision) &&
      typeof m.owner === 'string' && PUBKEY.test(m.owner) && typeof m.sig === 'string' && /^[0-9a-f]{128}$/.test(m.sig) &&
      Array.isArray(m.roles) && m.roles.length <= MAX_ROLES && m.roles.every((pair, index, roles) => Array.isArray(pair) &&
        pair.length === 2 && typeof pair[0] === 'string' && PUBKEY.test(pair[0]) && pair[0] !== m.owner &&
        (index === 0 || roles[index - 1][0] < pair[0]) && role(pair[1]))) {
    return { op: 'studio-roles', call: m.call, epoch: m.epoch, revision: m.revision, owner: m.owner, roles: m.roles, sig: m.sig }
  }
  if (m.op === 'studio-seat' && Object.keys(m).length === 6 && typeof m.join === 'string' && CALL.test(m.join) && integer(m.offered) &&
      (m.action === 'accept' || m.action === 'decline' || m.action === 'leave')) {
    return { op: m.op, call: m.call, epoch: m.epoch, join: m.join, offered: m.offered, action: m.action }
  }
  if (m.op === 'studio-stage' && Object.keys(m).length === 6 && integer(m.meetingVersion) &&
      typeof m.participant === 'string' && PUBKEY.test(m.participant) && typeof m.speaking === 'boolean') {
    return { op: m.op, call: m.call, epoch: m.epoch, meetingVersion: m.meetingVersion, participant: m.participant, speaking: m.speaking }
  }
  if (m.op === 'studio-role-request' && Object.keys(m).length === 6 && integer(m.revision) &&
      typeof m.participant === 'string' && PUBKEY.test(m.participant) &&
      (m.role === null || (role(m.role) && m.role !== 'admin'))) {
    return { op: m.op, call: m.call, epoch: m.epoch, revision: m.revision, participant: m.participant, role: m.role }
  }
  if (m.op !== 'studio-mix' || Object.keys(m).length !== 8 || typeof m.moderated !== 'boolean' || !integer(m.roleRevision) ||
      typeof m.source !== 'string' || (m.source !== 'room' && !SOURCE.test(m.source))) return undefined
  const source = m.source as StudioSource
  const control = studioControls(source).find(control => control === m.control)
  if (!control || typeof m.value !== 'number' || !Number.isInteger(m.value)) return undefined
  const { min, max } = MIX_CONTROLS[control]
  if (m.value < min || m.value > max || (control === 'gate' && m.value !== min && !isNoiseGateThreshold(m.value))) return undefined
  return { op: 'studio-mix', call: m.call, epoch: m.epoch, source, control, value: m.value, moderated: m.moderated, roleRevision: m.roleRevision }
}

function policyDigest(roomId: string, policy: Omit<StudioPolicy, 'sig'>): Uint8Array {
  if (!PUBKEY.test(roomId)) throw new Error('Invalid studio room')
  return sha256(new TextEncoder().encode(JSON.stringify([
    CALL_STUDIO_LABELS[0], roomId, policy.call, policy.epoch, policy.owner, policy.revision, policy.roles,
  ])))
}

export function signStudioRoles(roomId: string, scope: Scope, owner: string, roles: ReadonlyMap<string, StudioRole>, revision: number, key: Uint8Array): StudioPolicy {
  const policy = {
    op: 'studio-roles' as const, call: ROOM_ROLE_SCOPE, epoch: scope.epoch, owner, revision,
    roles: [...roles].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
  }
  const signed = { ...policy, sig: bytesToHex(schnorr.sign(policyDigest(roomId, policy), key)) }
  if (!studioMessage(JSON.stringify(signed))) throw new Error('Invalid studio roles')
  return signed
}

export function verifyStudioRoles(roomId: string, policy: StudioPolicy, authority: string): boolean {
  try { return schnorr.verify(hexToBytes(policy.sig), policyDigest(roomId, policy), hexToBytes(authority)) }
  catch { return false }
}

export function mayMix(mode: StudioMode, role: StudioRole | 'owner' | undefined, control: MixControl): boolean {
  return mode === 'open' || role === 'owner' || role === 'admin' || role === 'host' || role === 'co-host' ||
    (role === 'moderator' && control === 'mute')
}

type StudioEnvelope = Pick<ChatMessage, 'id' | 'device' | 'participant' | 'sentAt' | 'sentAtMs' | 'text'>
interface Edit { value: number; previous: number; by: string; at: number; id: string }
interface Intake { message: StudioEnvelope; payload: StudioMessage }

/** One value per control. The signed chat timestamp and id order concurrent
 * fader edits identically on every client, including after a relay replay. */
export class CallStudioState {
  readonly #verifyCache = new WeakMap<StudioEnvelope, boolean>()
  readonly #decoded = new WeakMap<StudioEnvelope, StudioMessage | null>()
  readonly #edits = new Map<string, Edit>()
  readonly #roles = new Map<string, StudioRole>()
  #policy?: StudioPolicy

  constructor(readonly room: string, readonly scope: Scope, readonly authority?: string) {}

  get revision(): number { return this.#policy?.revision ?? 0 }
  get roles(): ReadonlyMap<string, StudioRole> { return this.#roles }
  role(participant: string): StudioRole | 'owner' | undefined {
    return this.#policy?.owner === participant ? 'owner' : this.#roles.get(participant)
  }

  get(source: StudioSource, control: MixControl): number {
    return this.edit(source, control)?.value ?? MIX_CONTROLS[control].initial
  }

  edit(source: StudioSource, control: MixControl): Edit | undefined {
    return this.#edits.get(`${source}:${control}`)
  }

  ingest(messages: readonly StudioEnvelope[], mode: StudioMode, now: number): Intake[] {
    const entries: Intake[] = []
    let latest: StudioPolicy | undefined
    for (const message of messages) {
      let payload = this.#decoded.get(message)
      if (payload === undefined) {
        payload = studioMessage(message.text) ?? null
        this.#decoded.set(message, payload)
      }
      if (!payload || (payload.op !== 'studio-roles' && payload.call !== this.scope.call) || payload.epoch !== this.scope.epoch || message.sentAt > now + 5) continue
      if (payload.op === 'studio-roles') {
        if (!this.authority || payload.revision > (message.sentAt + 6) * 1000) continue
        if (!this.#verifyCache.has(message)) this.#verifyCache.set(message, verifyStudioRoles(this.room, payload, this.authority))
        if (!this.#verifyCache.get(message)) continue
        if (!latest || payload.revision > latest.revision || (payload.revision === latest.revision && payload.sig > latest.sig)) latest = payload
      }
      entries.push({ message, payload })
    }
    const accepted = this.#policy
    if (latest && (!accepted || latest.revision > accepted.revision || (latest.revision === accepted.revision && latest.sig > accepted.sig))) {
      this.#policy = latest
      this.#roles.clear()
      for (const [participant, role] of latest.roles) this.#roles.set(participant, role)
    }

    this.#edits.clear()
    const ordered = entries.filter(({ payload }) => payload.op === 'studio-mix').sort((a, b) => stamped(a.message, b.message))
    for (const { message, payload } of ordered) {
      if (payload.op !== 'studio-mix' || payload.moderated !== (mode === 'moderated') ||
          (mode === 'moderated' && (!this.#policy || payload.roleRevision !== this.revision)) ||
          !mayMix(mode, this.role(message.participant), payload.control)) continue
      const previous = this.get(payload.source, payload.control)
      this.#edits.set(`${payload.source}:${payload.control}`, {
        value: payload.value, previous, by: message.participant, at: message.sentAtMs ?? message.sentAt * 1000, id: message.id,
      })
    }
    return entries.filter(({ message, payload }) => (payload.op === 'studio-seat' || payload.op === 'studio-stage' || payload.op === 'studio-role-request') &&
      message.sentAt >= now - 15)
  }
}

function stamped(a: StudioEnvelope, b: StudioEnvelope): number {
  const time = (a.sentAtMs ?? a.sentAt * 1000) - (b.sentAtMs ?? b.sentAt * 1000)
  return time || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}
