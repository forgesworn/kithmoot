/**
 * Pre-crypto flood guard for chat event ingestion.
 *
 * Mirrors `SignalGuard`'s fixed-window budgeting: bounds signature verification
 * and NIP-44 decryption work per outer pubkey, per relay, and globally before
 * `decodeChatEvent` runs, while keeping known room devices and normal EOSE
 * history bursts uninterrupted.
 */

export const CHAT_FLOOD_WINDOW_SECONDS = 20
export const MAX_INVALID_CHAT_PER_PUBKEY = 8
export const MAX_INVALID_CHAT_PER_RELAY = 64
export const MAX_INVALID_CHAT_GLOBAL = 128
export const MAX_CHAT_DECODES_PER_WINDOW = 2048
export const MAX_TRACKED_CHAT_PUBKEYS = 4096
export const MAX_TRACKED_CHAT_RELAYS = 256
export const MAX_KNOWN_CHAT_DEVICES = 2048
export const MAX_REJECTED_CHAT_EVENTS = 2048

function bumpBoundedCount(map: Map<string, number>, key: string, limit: number): void {
  const next = (map.get(key) ?? 0) + 1
  if (map.has(key)) map.delete(key)
  map.set(key, next)
  while (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

export class ChatIngestGuard {
  #windowStart: number | undefined
  #totalDecodes = 0
  #invalidGlobal = 0
  readonly #invalidByPubkey = new Map<string, number>()
  readonly #invalidByRelay = new Map<string, number>()
  readonly #knownDevices = new Set<string>()

  markKnownDevice(pubkey: string): void {
    const key = pubkey.toLowerCase()
    if (this.#knownDevices.has(key)) return
    this.#knownDevices.add(key)
    while (this.#knownDevices.size > MAX_KNOWN_CHAT_DEVICES) {
      const oldest = this.#knownDevices.values().next().value
      if (oldest === undefined) break
      this.#knownDevices.delete(oldest)
    }
  }

  #ensureWindow(now: number): void {
    if (this.#windowStart === undefined || now < this.#windowStart || now - this.#windowStart >= CHAT_FLOOD_WINDOW_SECONDS) {
      this.#windowStart = now
      this.#totalDecodes = 0
      this.#invalidGlobal = 0
      this.#invalidByPubkey.clear()
      this.#invalidByRelay.clear()
    }
  }

  admit(pubkey: string, via: string | undefined, now: number, externalKnown = false): boolean {
    this.#ensureWindow(now)
    if (this.#totalDecodes >= MAX_CHAT_DECODES_PER_WINDOW) return false
    const key = pubkey.toLowerCase()
    const known = externalKnown || this.#knownDevices.has(key)
    if ((this.#invalidByPubkey.get(key) ?? 0) >= MAX_INVALID_CHAT_PER_PUBKEY) return false
    if (!known) {
      if (via !== undefined && (this.#invalidByRelay.get(via) ?? 0) >= MAX_INVALID_CHAT_PER_RELAY) return false
      if (this.#invalidGlobal >= MAX_INVALID_CHAT_GLOBAL) return false
    }
    this.#totalDecodes++
    return true
  }

  recordValid(pubkey: string): void {
    this.markKnownDevice(pubkey)
  }

  recordInvalid(pubkey: string, via: string | undefined, now: number): void {
    this.#ensureWindow(now)
    bumpBoundedCount(this.#invalidByPubkey, pubkey.toLowerCase(), MAX_TRACKED_CHAT_PUBKEYS)
    this.#invalidGlobal++
    if (via !== undefined) bumpBoundedCount(this.#invalidByRelay, via, MAX_TRACKED_CHAT_RELAYS)
  }
}
