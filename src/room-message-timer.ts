import { sha256 } from '@noble/hashes/sha2'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils'
import { schnorr } from '@noble/curves/secp256k1.js'

export const ROOM_MESSAGE_TIMER_LABELS = ['kithmoot/v1/message-timer:'] as const
export const MESSAGE_TIMER_SECONDS = [0, 300, 3600, 86400, 604800, 2592000] as const
export type MessageTimerSeconds = typeof MESSAGE_TIMER_SECONDS[number]

export interface RoomMessageTimer {
  op: 'message-timer'
  /** Unix second the setting takes effect. At most one change per second. */
  version: number
  seconds: MessageTimerSeconds
  sig: string
}

function valid(version: unknown, seconds: unknown): boolean {
  return typeof version === 'number' && Number.isSafeInteger(version) && version > 0
    && version <= Number.MAX_SAFE_INTEGER - 2592000
    && MESSAGE_TIMER_SECONDS.includes(seconds as MessageTimerSeconds)
}

export function isRoomMessageTimer(value: unknown): value is RoomMessageTimer {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const m = value as Record<string, unknown>
  return Object.keys(m).length === 4 && m.op === 'message-timer' && valid(m.version, m.seconds)
    && typeof m.sig === 'string' && /^[0-9a-f]{128}$/.test(m.sig)
}

function digest(roomId: string, version: number, seconds: MessageTimerSeconds): Uint8Array {
  if (!/^[0-9a-f]{64}$/i.test(roomId) || !valid(version, seconds)) throw Error('Invalid room message timer')
  const payload = ROOM_MESSAGE_TIMER_LABELS[0] + roomId.toLowerCase() + ':' + version + ':' + seconds
  return sha256(new TextEncoder().encode(payload))
}

export function signRoomMessageTimer(opts: {
  roomId: string; version: number; seconds: MessageTimerSeconds; authoritySk: Uint8Array
}): RoomMessageTimer {
  const { roomId, version, seconds, authoritySk } = opts
  const sig = bytesToHex(schnorr.sign(digest(roomId, version, seconds), authoritySk))
  return { op: 'message-timer', version, seconds, sig }
}

export function verifyRoomMessageTimer(roomId: string, authority: string, timer: unknown): timer is RoomMessageTimer {
  try {
    if (!isRoomMessageTimer(timer) || !/^[0-9a-f]{64}$/i.test(authority)) return false
    return schnorr.verify(hexToBytes(timer.sig), digest(roomId, timer.version, timer.seconds), hexToBytes(authority))
  } catch { return false }
}

/** One per room, shared by conversation logs. Keep the signed records across
 * restarts. The caller must synchronise these before opening the logs.
 * Replays cannot replace the current timer. Two different signed settings
 * for the same second suspend sending until the owner resolves the conflict. */
export class RoomMessageTimers {
  readonly #roomId: string
  readonly #authority: string
  #latest?: Readonly<RoomMessageTimer>
  #conflict = false
  // Restore in chronological order. Old settings continue to govern old sends.
  readonly #history: { timer: Readonly<RoomMessageTimer>; conflict: boolean }[] = []

  constructor(roomId: string, authority: string) {
    if (![roomId, authority].every(s => /^[0-9a-f]{64}$/i.test(s))) throw Error('Invalid room or authority')
    this.#roomId = roomId.toLowerCase()
    this.#authority = authority.toLowerCase()
  }

  apply(timer: unknown, now: number): boolean {
    if (!verifyRoomMessageTimer(this.#roomId, this.#authority, timer)
      || !Number.isSafeInteger(now) || timer.version > now) return false
    if (this.#latest && timer.version <= this.#latest.version) {
      if (timer.version === this.#latest.version && timer.seconds !== this.#latest.seconds) {
        this.#conflict = true
        this.#history[this.#history.length - 1]!.conflict = true
      }
      return false
    }
    this.#latest = Object.freeze({ ...timer })
    this.#history.push({ timer: this.#latest, conflict: false })
    this.#conflict = false
    return true
  }

  current(): Readonly<RoomMessageTimer> | undefined {
    return this.#latest
  }

  hasConflict(): boolean {
    return this.#conflict
  }

  records(): readonly Readonly<RoomMessageTimer>[] {
    return this.#history.map(entry => entry.timer)
  }

  forSend(roomId: string, now: number): Readonly<RoomMessageTimer> {
    if (this.#roomId !== roomId.toLowerCase() || this.#conflict || !Number.isSafeInteger(now)
      || !this.#latest || this.#latest.version > now) throw Error('Check the room message timer before sending')
    return this.#latest
  }

  accepts(roomId: string, sentAt: number, disappearsAt: number | undefined): boolean {
    if (roomId.toLowerCase() !== this.#roomId || !Number.isSafeInteger(sentAt)) return false
    for (let i = this.#history.length - 1; i >= 0; i--) {
      const { timer, conflict } = this.#history[i]!
      if (timer.version > sentAt) continue
      if (conflict) return false
      return disappearsAt === undefined ? timer.seconds === 0
        : Number.isSafeInteger(disappearsAt) && disappearsAt > sentAt
          && disappearsAt - sentAt <= (timer.seconds || 2592000)
    }
    return false
  }
}
