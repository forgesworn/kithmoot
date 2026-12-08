import { bytesToHex, randomBytes } from '@noble/hashes/utils'
import { sha256 } from '@noble/hashes/sha2'
import type { Event } from 'nostr-tools/pure'
import type { SignetSigner } from 'signet-login'
import type { RelayTransport } from '../../src/relay-pool.js'
import { verifyEventUncached } from '../../src/verify.js'
import type { DeviceStore } from './device-store.js'

export const CHAT_GROUPS_LABEL = 'kithmoot.chat-groups.v1'
const kind = 30078
const groupId = /^[a-f0-9]{32}$/
const chatId = /^[a-f0-9]{64}$/
export const newChatGroupId = () => bytesToHex(randomBytes(16))
export const chatGroupName = (name: string) => [...name.normalize('NFC').replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, '').trim()].slice(0, 60).join('')
export type ChatGroupColours = [background: string | null, text: string | null]
export const validChatGroupImage = (value: unknown): value is string => typeof value === 'string' && value.length <= 24000 &&
  /^data:image\/(jpe?g|webp|png);base64,[a-z0-9+/]+=*$/i.test(value)
const colour = (value: unknown) => value === null || typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)
type Change = ['group', string, string | null] | ['move', string, string | null] |
  ['colours', string, ChatGroupColours] | ['image', string, string | null] |
  ['pin', string, boolean] | ['order', '', string[]]
type Entry = [...Change, number, string]
type Saved = { entry: Entry; pending?: true }
const entryKey = ([field, id]: Change | Entry) => field + ':' + id
const bucket = ([field, id]: Change | Entry) => field === 'image' ? 'image-' + id
  : field === 'group' || field === 'colours' ? 'group-' + id : field === 'order' ? 'layout' : id.slice(0, 2)
const wins = (entry: Entry, old?: Entry) => !old || entry[3] > old[3] || entry[3] === old[3] && entry[4] > old[4]
const address = (writer: string, shard: string) => bytesToHex(sha256(new TextEncoder().encode(writer + ':' + shard)))

function validEntry(raw: unknown, now: number): raw is Entry {
  if (!Array.isArray(raw) || raw.length !== 5) return false
  const [field, id, value, clock, writer] = raw
  if (typeof id !== 'string' || typeof writer !== 'string' || !groupId.test(writer) ||
      !Number.isSafeInteger(clock) || clock < 0 || clock > now + 86400000) return false
  switch (field) {
    case 'group': return groupId.test(id) && (value === null || typeof value === 'string' && !!value && chatGroupName(value) === value)
    case 'colours': return groupId.test(id) && Array.isArray(value) && value.length === 2 && value.every(colour)
    case 'image': return groupId.test(id) && (value === null || validChatGroupImage(value))
    case 'move': return chatId.test(id) && (value === null || typeof value === 'string' && groupId.test(value))
    case 'pin': return chatId.test(id) && typeof value === 'boolean'
    case 'order': return id === '' && Array.isArray(value) && value.length <= 250 &&
      new Set(value).size === value.length && value.every(item => typeof item === 'string' && groupId.test(item))
    default: return false
  }
}

/** Each edit is a register. A device publishes its merged registers in
 * independently replaceable shards. Two offline devices editing distinct chats
 * converge without either device having to win the whole settings document. */
export class ChatGroups {
  #entries = new Map<string, Saved>()
  #prefix: string
  #writer = newChatGroupId()
  #off?: () => void
  #closed = false
  #receiving = Promise.resolve()
  #sending?: Promise<void>
  #flushAgain = false
  #retry?: ReturnType<typeof setTimeout>
  #attention = false
  #seen = new Set<string>()
  #sentAt = new Map<string, number>()

  constructor(private store: DeviceStore, private signer: SignetSigner, private changed: () => void,
    private relay?: RelayTransport, private current = () => false, private now = Date.now) {
    this.#prefix = CHAT_GROUPS_LABEL + '.' + signer.pubkey + '.'
    this.reload()
  }

  reload(): void {
    for (const key of this.store.keys()) {
      if (!key.startsWith(this.#prefix)) continue
      try {
        const saved = JSON.parse(this.store.get(key) ?? 'null') as Saved | null
        if (saved && validEntry(saved.entry, this.now()) && key === this.#prefix + entryKey(saved.entry)) this.#entries.set(entryKey(saved.entry), saved)
      } catch { /* Keep the rest of the local layout if one entry is corrupt. */ }
    }
  }
  get waiting(): boolean { return this.#attention }
  get syncEnabled(): boolean { return !!this.signer.nip44 && this.#live() }
  #live(): boolean { return !this.#closed && this.current() }
  start(): void {
    if (!this.relay || !this.syncEnabled) return
    this.#off = this.relay.subscribe([{ kinds: [kind], authors: [this.signer.pubkey], '#l': [CHAT_GROUPS_LABEL] }],
      event => {
        if (this.#seen.has(event.id)) return
        if (this.#seen.size >= 2048) this.#seen.delete(this.#seen.values().next().value!)
        this.#seen.add(event.id)
        this.#receiving = this.#receiving.then(() => this.#receive(event)).catch(() => {})
      }, () => { void this.#flush() })
    void this.#flush()
  }
  close(): void {
    this.#closed = true
    this.#off?.()
    clearTimeout(this.#retry)
  }

  groups(): { id: string; name: string; colours?: ChatGroupColours; image?: string }[] {
    const names = new Map<string, string>()
    for (const { entry } of this.#entries.values()) if (entry[0] === 'group' && entry[2]) names.set(entry[1], entry[2])
    const order = this.#entries.get('order:')?.entry[2] as string[] | undefined
    const ids = [...new Set([...(order ?? []), ...[...names.keys()].sort()])]
    return ids.filter(id => names.has(id)).map(id => ({
      id, name: names.get(id)!, colours: this.#entries.get('colours:' + id)?.entry[2] as ChatGroupColours | undefined,
      image: (this.#entries.get('image:' + id)?.entry[2] as string | null | undefined) ?? undefined,
    }))
  }
  groupFor(chat: string): string | undefined {
    const id = this.#entries.get('move:' + chat)?.entry[2]
    return typeof id === 'string' && typeof this.#entries.get('group:' + id)?.entry[2] === 'string' ? id : undefined
  }
  pinFor(chat: string): boolean | undefined { return this.#entries.get('pin:' + chat)?.entry[2] as boolean | undefined }

  importPins(ids: Iterable<string>): void {
    let changed = false
    if (this.#closed) return
    this.reload()
    for (const id of ids) {
      if (!chatId.test(id) || this.#entries.has('pin:' + id)) continue
      // A pin edited on an account client always beats a legacy device pin.
      this.#save({ entry: ['pin', id, true, 0, this.#writer], pending: true })
      changed = true
    }
    if (changed) { this.changed(); void this.#flush() }
  }

  change(change: Change): void {
    this.#change([change])
  }

  createGroup(label: string, chats: readonly string[] = []): void {
    this.reload()
    const ids = this.groups().map(group => group.id)
    if (ids.length >= 250) throw new Error('The chat list has reached 250 groups.')
    const id = newChatGroupId()
    const moves = [...new Set(chats)].map((chat): Change => ['move', chat, id])
    this.#change([['group', id, label], ['order', '', [...ids, id]], ...moves])
  }

  #change(changes: Change[]): void {
    if (this.#closed) return
    this.reload()
    const entries: Entry[] = []
    const at = this.now()
    for (const change of changes) {
      const old = this.#entries.get(entryKey(change))?.entry
      if (old && JSON.stringify(old[2]) === JSON.stringify(change[2])) continue
      const entry: Entry = [...change, Math.max(at, (old?.[3] ?? 0) + 1), this.#writer]
      if (!validEntry(entry, at)) throw new Error('Check the chat group name or order.')
      entries.push(entry)
    }
    if (!entries.length) return
    const written: { key: string; previous: Saved | undefined }[] = []
    try {
      for (const entry of entries) {
        const key = entryKey(entry), previous = this.#entries.get(key)
        this.#save({ entry, pending: true })
        written.push({ key, previous })
      }
    } catch (error) {
      // Free newly allocated keys before restoring any larger previous values.
      for (const { key, previous } of written) {
        if (previous) continue
        this.store.remove(this.#prefix + key)
        this.#entries.delete(key)
      }
      for (const { previous } of written) if (previous) this.#save(previous)
      throw error
    }
    this.changed()
    void this.#flush()
  }
  #save(saved: Saved): void {
    const key = entryKey(saved.entry)
    this.store.set(this.#prefix + key, JSON.stringify(saved))
    this.#entries.set(key, saved)
  }

  async #receive(event: Event): Promise<void> {
    const d = event.tags[0]?.[1]
    if (!this.syncEnabled || event.kind !== kind || event.pubkey !== this.signer.pubkey ||
        !d || !chatId.test(d) || JSON.stringify(event.tags) !== JSON.stringify([['d', d], ['l', CHAT_GROUPS_LABEL]]) ||
        event.content.length > 90000 || !verifyEventUncached(event)) return
    const raw = JSON.parse(await this.signer.nip44!.decrypt(this.signer.pubkey, event.content))
    if (!this.syncEnabled || raw?.v !== 1 || typeof raw.writer !== 'string' || !groupId.test(raw.writer) ||
        typeof raw.shard !== 'string' || !/^(layout|[a-f0-9]{2}|(?:group|image)-[a-f0-9]{32})$/.test(raw.shard) || address(raw.writer, raw.shard) !== d ||
        !Array.isArray(raw.entries) || raw.entries.length > 1200 ||
        !raw.entries.every((entry: unknown) => validEntry(entry, this.now()) && bucket(entry) === raw.shard)) return
    this.reload()
    let changed = false
    for (const entry of raw.entries as Entry[]) {
      if (!wins(entry, this.#entries.get(entryKey(entry))?.entry)) continue
      this.#save({ entry })
      changed = true
    }
    if (changed) this.changed()
  }
  #flush(): Promise<void> | undefined {
    if (!this.relay || !this.syncEnabled) return
    if (this.#sending) { this.#flushAgain = true; return this.#sending }
    clearTimeout(this.#retry)
    this.#retry = undefined
    this.#sending = this.#publish().catch(() => {
      if (!this.#live()) return
      this.#attention = true
      this.changed()
      this.#retry = setTimeout(() => { void this.#flush() }, 30000)
    }).finally(() => {
      this.#sending = undefined
      if (!this.#flushAgain) return
      this.#flushAgain = false
      if (!this.#retry) void this.#flush()
    })
    return this.#sending
  }
  async #publish(): Promise<void> {
    while (this.syncEnabled) {
      this.reload()
      const pending = [...this.#entries.values()].filter(saved => saved.pending)
      if (!pending.length) {
        if (this.#attention) { this.#attention = false; this.changed() }
        return
      }
      const shard = bucket(pending[0].entry)
      const entries = [...this.#entries.values()].map(saved => saved.entry).filter(entry => bucket(entry) === shard)
      const created_at = Math.max(Math.floor(this.now() / 1000), (this.#sentAt.get(shard) ?? 0) + 1)
      const tags = [['d', address(this.#writer, shard)], ['l', CHAT_GROUPS_LABEL]]
      const content = await this.signer.nip44!.encrypt(this.signer.pubkey,
        JSON.stringify({ v: 1, writer: this.#writer, shard, entries }))
      if (!this.syncEnabled) return
      const event = await this.signer.signEvent({ kind, tags, created_at, content })
      if (!this.syncEnabled) return
      if (event.pubkey !== this.signer.pubkey || event.kind !== kind || event.created_at !== created_at ||
          event.content !== content || JSON.stringify(event.tags) !== JSON.stringify(tags) || !verifyEventUncached(event)) {
        throw new Error('Signer returned a different event')
      }
      this.#sentAt.set(shard, created_at)
      const relay = this.relay!
      if (relay.publishGuarded) await relay.publishGuarded(event, () => this.syncEnabled)
      else await relay.publish(event)
      if (!this.syncEnabled) return
      this.reload()
      for (const entry of entries) {
        const saved = this.#entries.get(entryKey(entry))
        if (saved?.pending && JSON.stringify(saved.entry) === JSON.stringify(entry)) this.#save({ entry })
      }
    }
  }
}
