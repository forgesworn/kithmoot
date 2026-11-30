import { xchacha20poly1305 } from '@noble/ciphers/chacha.js'
import { hkdf } from '@noble/hashes/hkdf'
import { sha256 } from '@noble/hashes/sha2'
import { bytesToHex, randomBytes } from '@noble/hashes/utils'
import { base64 } from '@scure/base'
import type { DeviceStore } from './device-store.js'
import type { ConversationDraft } from './drafts.js'

export interface DraftScope { account: string; roomId: string; deviceKey: Uint8Array }
const prefix = 'kithmoot.draft.v1.'
const utf8 = new TextEncoder()
const maxBytes = 128 * 1024

function snapshot(draft: ConversationDraft): string | null {
  if (draft.editing || (!draft.text && !draft.replyTo)) return null
  const target = draft.replyTo
  // Bind the reply and its thread, without retaining another member's text,
  // attachments or keys. The live timeline supplies the quote when available.
  const reply = target && { id: target.id, participant: target.participant, thread: target.thread, reply: target.reply }
  return JSON.stringify({ text: draft.text, reply, mentions: [...(draft.pickedMentions ?? [])] })
}

/** A separate authenticated record per composer. Only a device that already
 * holds saved membership supplies a key. A full profile copy may contain
 * that device key; this is the ordinary room store's protection boundary. */
export class SavedDrafts {
  readonly #key: Uint8Array
  readonly #prefix: string
  readonly #seen = new WeakMap<ConversationDraft, { value: string | null; bytes: string | null }>()
  constructor(private readonly store: DeviceStore, scope: DraftScope, private readonly retained = () => true) {
    this.#prefix = prefix + scope.roomId + '.' + scope.account + '.'
    this.#key = hkdf(sha256, scope.deviceKey, undefined, this.#prefix, 32)
  }

  #address(channel: string | undefined): string {
    return this.#prefix + bytesToHex(hkdf(sha256, this.#key, undefined, JSON.stringify([channel ?? null]), 16))
  }

  restore(draft: ConversationDraft): void {
    const address = this.#address(draft.channel)
    try {
      if (!this.retained()) return
      const stored = this.store.get(address)
      if (stored !== null) {
        if (stored.length > 2 * maxBytes) return
        const bytes = base64.decode(stored)
        const plain = xchacha20poly1305(this.#key, bytes.subarray(0, 24), utf8.encode(address)).decrypt(bytes.subarray(24))
        const row = JSON.parse(new TextDecoder().decode(plain))
        if (typeof row.text !== 'string' || !Array.isArray(row.mentions)) return
        draft.text = row.text
        draft.selectionStart = draft.selectionEnd = row.text.length
        if (row.reply) draft.replyTo = { ...row.reply, text: 'Original message' }
        draft.pickedMentions = new Map(row.mentions)
      }
      this.#seen.set(draft, { value: snapshot(draft), bytes: stored })
    } catch { /* Unavailable or unreadable storage: preserve the original. */ }
  }

  save(draft: ConversationDraft): boolean {
    const previous = this.#seen.get(draft)
    if (!previous) return false
    const value = snapshot(draft)
    const address = this.#address(draft.channel)
    try {
      if (!this.retained() || this.store.get(address) !== previous.bytes) return false
      if (previous.value === value) return true
      let stored: string | null = null
      if (value !== null) {
        const data = utf8.encode(value)
        if (data.length > maxBytes) return false
        const nonce = randomBytes(24)
        const encrypted = xchacha20poly1305(this.#key, nonce, utf8.encode(address)).encrypt(data)
        const bytes = new Uint8Array(nonce.length + encrypted.length)
        bytes.set(nonce); bytes.set(encrypted, nonce.length)
        stored = base64.encode(bytes)
        this.store.set(address, stored)
      } else this.store.remove(address)
      this.#seen.set(draft, { value, bytes: stored })
      return true
    } catch { return false }
  }

  saved(draft: ConversationDraft): boolean {
    try {
      const seen = this.#seen.get(draft)
      return !!seen && !draft.editing && this.retained() && seen.value === snapshot(draft) &&
        this.store.get(this.#address(draft.channel)) === seen.bytes
    } catch { return false }
  }
}

export function forgetSavedDrafts(store: DeviceStore, roomId: string, account?: string): void {
  const roomPrefix = prefix + roomId + '.' + (account === undefined ? '' : account + '.')
  for (const key of store.keys()) if (key.startsWith(roomPrefix)) store.remove(key)
}
