/** Private, per-room Nostr bookmarks. Never uploads the visitor's history.
 * Random addressable identifiers keep room ids out of public tags. Separate
 * records prevent two devices saving different rooms from overwriting a list.
 * Encrypted tombstones prevent an older relay copy resurrecting a removal.
 *
 * A record may also carry `admission`: the room secret of a group this
 * account is already a member of, so a new device opens the room without
 * the group's signed invitation, which public relays drop after a day or
 * two; or of a room the account keeps on a node, so another of its devices
 * with the room's owner key opens it without the room's keeper. It sits beside `room`, not inside it, and is encrypted to the
 * account's own key with the rest of the record. The cost, stated plainly:
 * a relay may keep an old copy of a replaceable record, so a tombstone no
 * longer removes the secret from every relay, only from the record the
 * account reads. Only the account's signer can decrypt it.
 *
 * A record may also carry `owner`: the room's owner key, with the people the
 * room counts as members and those removed from it, so every device signed
 * in as the account can keep the room, not only the one that made it (see
 * room-owner-share.ts). The same cost applies, and more: a signed-in device
 * that is lost keeps owner control of the room. The owner chose that.
 */
import type { SignetSigner } from 'signet-login'
import type { Event } from 'nostr-tools/pure'
import { hexToBytes } from '@noble/hashes/utils'
import type { RelayTransport } from '../../src/relay-pool.js'
import { verifyEventUncached } from '../../src/verify.js'
import { memoryDeviceStore, type DeviceStore } from './device-store.js'
import { ROOM_PREFIX, rememberRoom, forgetRoom, knownRoom, type KnownRoom } from './rooms-store.js'
import { deriveRoom } from '../../src/room.js'
import { mergeSharedOwner, readSharedOwner, sharedOwnerNews, type SharedOwner } from './room-owner-share.js'
import { parseNodeRoomLink } from '@forgesworn/fold-kit/node-room'

const APP = 'kithmoot.rooms.v1'
const KIND = 30078
/** Signer requests in flight at once, and how many refusals in a row end a
 *  lookup's asking until the person retries. A remote signer is reached over
 *  the same relays that carry the bookmarks, and they rate-limit a burst. */
const DECRYPT_CONCURRENCY = 3
const REFUSAL_LIMIT = 3
/** The room secret, hex, of a group the account belongs to, or of a room
 *  it keeps on a node, so another of its devices can open the room without
 *  the group's signed invitation or the node room's keeper. */
interface RecordAdmission { secret: string }
interface RecordValue { roomId: string; at: number; room?: KnownRoom; admission?: RecordAdmission; owner?: SharedOwner }
/** How a bookmark's admission meets this device's own kept memberships.
 *  `current` is what to attach when saving a room; `adopt` takes in a secret
 *  that arrived with a bookmark, and must not overwrite one already kept. */
export interface BookmarkAdmissions {
  /** A node reservation is local recovery state until the keeper is admitted. */
  defer?(room: KnownRoom): boolean
  current(room: KnownRoom): string | undefined
  adopt(room: KnownRoom, secret: string): void
  /** A self-destructing room is about to go from the account's list,
   *  because another of the person's devices tidied it away. This device
   *  still has its own events in the room to delete, so it is handed the
   *  room first. */
  forgetting?(room: KnownRoom): void
  /** The owner key this device holds for a room, with its members and
   *  removals, to attach when saving. */
  owner?(room: KnownRoom): SharedOwner | undefined
  /** Take in an owner key that arrived with a bookmark. The embedding checks
   *  it against the authority this device already pins for the room. */
  adoptOwner?(room: KnownRoom, owner: SharedOwner): void
}
const SECRET_HEX = /^[0-9a-f]{64}$/
/** An admission is kept only when the secret it names is the room's own. */
function validAdmission(value: unknown, roomId: string): RecordAdmission | undefined {
  const secret = (value as RecordAdmission | undefined)?.secret
  if (typeof secret !== 'string' || !SECRET_HEX.test(secret)) return undefined
  try { return deriveRoom(hexToBytes(secret)).roomId === roomId ? { secret } : undefined } catch { return undefined }
}
/** `event` is the signed copy, kept so a record a relay has lost can be put
 *  back exactly as it was, without the signer. Absent on older caches. It
 *  costs about a kilobyte a room in this browser's storage. */
interface RecordEntry extends RecordValue { d: string; id: string; event?: Event }
interface Pending { value: RecordValue; d: string; event?: Event }

/** Match NIP-01 replacement: whole seconds, then the lowest event id. */
function newer(a: { at: number; id: string }, b: { at: number; id: string }): boolean {
  const seconds = Math.floor(a.at / 1000) - Math.floor(b.at / 1000)
  return seconds > 0 || (seconds === 0 && a.id < b.id)
}

/** Only bookmark metadata is account-scoped; admissions stay device-local. */
export function accountRoomStore(store: DeviceStore, pubkey: string): DeviceStore {
  const prefix = `kithmoot.account.${pubkey}.`
  const keyFor = (key: string) => key.startsWith(ROOM_PREFIX) ? prefix + key : key
  return {
    get: key => store.get(keyFor(key)),
    set: (key, value) => store.set(keyFor(key), value),
    remove: key => store.remove(keyFor(key)),
    keys: () => store.keys().filter(key => key.startsWith(prefix + ROOM_PREFIX)).map(key => key.slice(prefix.length)),
  }
}

export class RoomBookmarks {
  readonly rooms: DeviceStore
  /** A pending or recovered tombstone must also suppress old account inbox
   * invitations, so another carrier cannot resurrect a forgotten room. */
  forgotten(roomId: string): boolean {
    const value = this.#pending.get(roomId)?.value ?? this.#records.get(roomId)
    return !!value && !value.room
  }
  #records = new Map<string, RecordEntry>()
  #pending = new Map<string, Pending>()
  /** One attempt per change. A failure stays in the journal for an explicit
   * retry, without holding up a different room or prompting again for it. */
  #outgoing = new Set<string>()
  /** Current edits take the next turn ahead of a backlog of older repairs. */
  #maintenance = new Set<string>()
  /** Only previously signed work may resume without asking the signer. */
  #resume = new Map<string, Pending>()
  #failures = new Map<string, 'encrypt' | 'sign' | 'publish' | 'save'>()
  #closed = false
  #busy = false
  #roomListRefresh?: ReturnType<typeof setTimeout>
  /** Counts the outcomes a save has reported. A lookup carries the count it
   *  was armed with, so a relay that answers late cannot replace a newer
   *  save's outcome with news of a lookup that started before it. */
  #reports = 0
  #off?: () => void
  #lookupEnded = false
  #finishLookup?: () => void
  #prefix: string
  /** Bookmark events the signer is being asked about. Every relay sends its
   *  own copy of a bookmark, and a remote signer answers each request over
   *  those same relays, so a copy must not become another request. */
  #decrypting = new Set<string>()
  /** Bookmark events the signer could not decrypt. Not asked again until an
   *  explicit retry, so a refusing signer is not hammered on every
   *  reconnect. */
  #undecryptable = new Set<string>()
  /** Decryptions in a row the signer has refused, reset by any success. */
  #refusals = 0
  #active = 0
  #queued: Array<() => void> = []
  /** The newest copy of each record, by `d`, that any relay returned in the
   *  current lookup, in whole seconds. A pool passes on only the first copy
   *  of an event, so this says a record is somewhere, never where. */
  #seen = new Map<string, number>()
  /** Records already put back this session, by `d`, so a relay that keeps
   *  refusing one is not sent it again on every reconnect. */
  #repaired = new Set<string>()
  /** The next lookup's end puts back lost records even when it found none:
   *  an explicit retry is the person asking for exactly that. */
  #forceRepair = false
  /** Records the current repair is putting back. */
  #repairing = 0
  constructor(
    private store: DeviceStore,
    private signer: SignetSigner,
    private relay: RelayTransport,
    private changed: () => void,
    private status: (message: string) => void,
    private admissions?: BookmarkAdmissions,
    private networkEnabled: () => boolean = () => true,
  ) {
    this.rooms = accountRoomStore(store, signer.pubkey)
    this.#prefix = `kithmoot.bookmarks.${signer.pubkey}.`
    for (const key of store.keys().filter(key => key.startsWith(this.#prefix))) {
      try {
        const saved = JSON.parse(store.get(key)!) as { record?: RecordEntry; pending?: Pending }
        if (saved.record) this.#records.set(saved.record.roomId, saved.record)
        // Older clients queued a bookmark before the node accepted the room.
        // Leave its local recovery data alone. Admission calls save again.
        if (saved.pending && !(saved.pending.value.room && admissions?.defer?.(saved.pending.value.room))) {
          this.#pending.set(saved.pending.value.roomId, saved.pending)
          if (saved.pending.event) this.#resume.set(saved.pending.value.roomId, saved.pending)
        }
      } catch { /* A broken cache must not stop sign-in. */ }
    }
  }

  get lookupState(): 'decrypt-failed' | 'checking' | 'finished' {
    if (this.#undecryptable.size) return 'decrypt-failed'
    return this.#lookupEnded && !this.#decrypting.size ? 'finished' : 'checking'
  }

  start(): void { this.#startLookup(true) }

  #startLookup(repair: boolean): void {
    if (!this.networkEnabled()) return
    if (!this.signer.nip44) {
      this.status('Rooms are saved for this account in this browser only: this signer does not support NIP-44 encryption.')
      return
    }
    this.status(this.#pending.size ? 'Some room changes are not synced. Retry when your signer and relays are available.' : 'Looking for your encrypted room bookmarks. Relay availability determines what can be restored.')
    this.#off?.()
    this.#finishLookup?.()
    this.#lookupEnded = false
    this.#seen.clear()
    const armed = this.#reports
    this.#off = this.relay.subscribe([{ kinds: [KIND], authors: [this.signer.pubkey], '#l': [APP] }], event => {
      void this.receive(event)
    }, () => {
      if (this.#closed) return
      this.#lookupEnded = true
      if (repair) { this.#resumeJournal(); this.#shareOwners(); this.#repair() }
      // EOSE can arrive while the signer is still decrypting bookmarks.
      this.#settleLookup(armed)
    })
  }

  #settleLookup(armed?: number): void {
    if (!this.#lookupEnded || this.#decrypting.size || this.#closed) return
    this.#finishLookup?.()
    if (this.#undecryptable.size) {
      if (!this.#pending.size) this.status('Your signer could not decrypt some room bookmarks. Allow NIP-44 decryption for KithMoot, then retry room sync.')
    } else if (!this.#pending.size && (armed === this.#reports || armed === undefined && !this.#records.size)) {
      this.status(this.#upToDate())
    }
  }

  /** Retry the account's read on its configured relays without requesting
   * a repair or republishing saved records. */
  async retryLookup(signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.#closed || !this.networkEnabled() || !this.signer.nip44) return
    this.#undecryptable.clear()
    this.#refusals = 0
    this.#startLookup(false)
    if (this.#lookupEnded && !this.#decrypting.size) return
    await new Promise<void>(resolve => {
      const finish = () => {
        this.#finishLookup = undefined
        signal.removeEventListener('abort', finish)
        resolve()
      }
      this.#finishLookup = finish
      signal.addEventListener('abort', finish, { once: true })
    })
  }

  async receive(event: Event): Promise<void> {
    if (this.#closed || event.kind !== KIND || event.pubkey !== this.signer.pubkey ||
        event.content.length > 60_000 || !verifyEventUncached(event) ||
        !event.tags.some(t => t[0] === 'l' && t[1] === APP)) return
    const d = event.tags.find(t => t[0] === 'd')?.[1]
    if (!d || !/^kithmoot\.rooms\.v1\.[0-9a-f-]{36}$/.test(d)) return
    this.#seen.set(d, Math.max(this.#seen.get(d) ?? 0, event.created_at))
    // An empty signed record can mark a relay address as seen, but has nothing to decrypt.
    if (!event.content) return
    // Returning on the same browser does not need another signer prompt
    // for an event already decrypted into this account's local cache.
    const cached = [...this.#records.values()].find(record => record.id === event.id)
    if (cached) {
      // An older cache learns the signed copy, so it can be put back later.
      if (!cached.event) { cached.event = event; this.#persist(cached.roomId) }
      return
    }
    if (this.#decrypting.has(event.id) || this.#undecryptable.has(event.id)) return
    this.#decrypting.add(event.id)
    try {
      const plaintext = await this.#decrypt(event)
      if (plaintext === undefined) return
      const value = JSON.parse(plaintext) as RecordValue
      if (this.#closed || !/^[0-9a-f]{64}$/.test(value.roomId) || !Number.isSafeInteger(value.at) ||
          Math.floor(value.at / 1000) !== event.created_at || event.created_at > Date.now() / 1000 + 60) return
      if (value.room) {
        if (value.room.roomId !== value.roomId) return
        // Validate links and names through the same rules as local visits.
        value.room = rememberRoom(memoryDeviceStore(), value.room)
      }
      const admission = value.room ? validAdmission(value.admission, value.roomId) : undefined
      if (admission) value.admission = admission; else delete value.admission
      const owner = value.room ? readSharedOwner(value.owner) : undefined
      if (owner) value.owner = owner; else delete value.owner
      const incoming: RecordEntry = { ...value, d, id: event.id, event }
      const previous = this.#records.get(value.roomId)
      if (previous && !newer(incoming, previous)) return
      const pending = this.#pending.get(value.roomId)
      this.#records.set(value.roomId, incoming)
      // A relay returning the very event still pending means it arrived after
      // the publish gave up waiting: it is no longer pending.
      if (pending && (pending.event ? pending.event.id === event.id || newer(incoming, { at: pending.value.at, id: pending.event.id })
        : Math.floor(value.at / 1000) > Math.floor(pending.value.at / 1000))) this.#pending.delete(value.roomId)
      if (!this.#pending.has(value.roomId)) this.#apply(value)
      if (value.room && admission) try { this.admissions?.adopt(value.room, admission.secret) } catch { /* The room still lists; only the way back in goes unwritten. */ }
      if (value.room && owner) try { this.admissions?.adoptOwner?.(value.room, owner) } catch { /* Only keeping the room from this device goes unwritten. */ }
      this.#persist(value.roomId)
      // Storing a room and its admission is immediate. Rebuilding every list
      // and watcher for each event in a relay replay makes sign-in stall.
      // A removal still stops its watches synchronously.
      const first = this.#roomListRefresh === undefined
      if (!value.room) this.#refreshNow()
      else if (first) this.#roomListRefresh = setTimeout(() => this.#refreshNow(), 40)
      // An older app saving this room drops the owner it does not know; a
      // device holding the key puts it back, with any removal it knows of.
      if (value.room && !this.#pending.has(value.roomId)) this.#shareOwner(value.room)
      if (first && !this.#pending.size) this.status('Encrypted room bookmarks loaded. Opening a room may still need an online member to let this device in.')
    } catch { /* Unreadable, malformed or foreign data never reaches the UI. */ }
    finally {
      this.#decrypting.delete(event.id)
      this.#settleLookup()
    }
  }

  #refreshNow(): void {
    clearTimeout(this.#roomListRefresh)
    this.#roomListRefresh = undefined
    if (!this.#closed) this.changed()
  }

  /** One decryption, with a few at a time. Undefined when it was skipped
   *  or the signer would not do it. */
  async #decrypt(event: Event): Promise<string | undefined> {
    if (this.#active < DECRYPT_CONCURRENCY) this.#active++
    else await new Promise<void>(resolve => this.#queued.push(resolve))
    try {
      if (this.#closed) return undefined
      if (this.#refusals >= REFUSAL_LIMIT) { this.#undecryptable.add(event.id); return undefined }
      try {
        const plaintext = await this.signer.nip44!.decrypt(this.signer.pubkey, event.content)
        this.#refusals = 0
        return plaintext
      } catch {
        this.#undecryptable.add(event.id)
        if (++this.#refusals === REFUSAL_LIMIT && !this.#closed) this.#report('Your signer refused to decrypt your room bookmarks. Allow NIP-44 decryption for KithMoot in your signer, then retry room sync.')
        return undefined
      }
    } finally {
      const next = this.#queued.shift()
      if (next) next(); else this.#active--
    }
  }

  save(room: KnownRoom): void {
    if (this.#closed || this.admissions?.defer?.(room)) return
    // Having joined, and as whom, is this device's own: a bookmark is read by
    // every device that holds the account, and a join on one is not a join on
    // another.
    const { joinedAt: _joinedAt, joinedAs: _joinedAs, readingPlace: _place, connectedAt: _connected, ...shared } = room
    room = shared
    const previous = this.#pending.get(room.roomId)?.value ?? this.#records.get(room.roomId)
    // Keep the secret a record already carries when this device has none of
    // its own: a save from a device that lacks it must not drop it.
    const secret = this.admissions?.current(room) ?? previous?.admission?.secret
    // The same for the owner key, whose lists only grow.
    const owner = mergeSharedOwner(this.#heldOwner(room), previous?.owner)
    if (previous?.room?.link === room.link && previous.room.name === room.name && previous.room.chatLabel === room.chatLabel && previous.admission?.secret === secret
      && previous.room.endsAt === room.endsAt && !!previous.room.destruct === !!room.destruct && !sharedOwnerNews(previous.owner, owner)) return
    this.#queue({ roomId: room.roomId, at: Date.now(), room, ...(secret ? { admission: { secret } } : {}), ...(owner ? { owner } : {}) })
  }

  #heldOwner(room: KnownRoom): SharedOwner | undefined {
    try { return readSharedOwner(this.admissions?.owner?.(room)) } catch { return undefined }
  }

  /** Save a room again when this device holds news its record lacks: the
   *  owner key itself, a removal, or the secret of a room on a node, which
   *  the account's other devices need to open it with the key. Each save is
   *  a signer request, so nothing else, not even new members or a group's
   *  secret, which travels with the group's own saves, sends one. */
  #shareOwner(room: KnownRoom): void {
    const previous = this.#pending.get(room.roomId)?.value ?? this.#records.get(room.roomId)
    if (!previous?.room) return
    const owners = sharedOwnerNews(previous.owner, mergeSharedOwner(this.#heldOwner(room), previous.owner))
    let secret: string | undefined
    if (!owners && !previous.admission && parseNodeRoomLink(previous.room.link, Math.floor(previous.room.openedAt))?.room === previous.room.roomId) {
      try { secret = this.admissions?.current(previous.room) } catch { secret = undefined }
    }
    if (owners || secret) this.save(previous.room)
  }

  /** Once a session, after the first lookup: give every room whose owner key
   *  or secret this device holds to the account, so the person's other
   *  devices can keep it and open it. Rooms saved before either was shared
   *  get theirs this way. */
  #ownersShared = false
  #shareOwners(): void {
    if (this.#ownersShared || !this.admissions || !this.signer.nip44) return
    this.#ownersShared = true
    for (const record of [...this.#records.values()]) if (record.room && !this.#pending.has(record.roomId)) this.#shareOwner(record.room)
  }

  remove(roomId: string): void {
    this.#queue({ roomId, at: Date.now() })
  }

  /** The room secret the account's record of a room carries, if it carries
   *  one that is the room's own. Nothing for a room the account removed. */
  admissionSecret(roomId: string): string | undefined {
    const value = this.#pending.get(roomId)?.value ?? this.#records.get(roomId)
    return value?.room ? validAdmission(value.admission, roomId)?.secret : undefined
  }

  /**
   * Remove a room and wait for a relay to accept the tombstone. Resolves
   * with the tombstone's `d`, or undefined when none was accepted in time,
   * or when this signer cannot sync bookmarks at all.
   */
  async removeAndConfirm(roomId: string, timeoutMs = 20_000): Promise<string | undefined> {
    this.remove(roomId)
    const pending = this.#pending.get(roomId)
    if (!pending) return undefined
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline && !this.#closed) {
      if (this.#pending.get(roomId) !== pending) {
        const record = this.#records.get(roomId)
        return record && !record.room && record.d === pending.d ? record.d : undefined
      }
      if (!this.networkEnabled() || !this.signer.nip44) return undefined
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    return undefined
  }

  /** Forget this browser's copy of a room's bookmark record, tombstone
   *  included. Only for a room being tidied away entirely. */
  dropLocalRecord(roomId: string): void {
    this.#records.delete(roomId)
    this.#pending.delete(roomId)
    this.#outgoing.delete(roomId)
    this.#maintenance.delete(roomId)
    this.#resume.delete(roomId)
    this.#failures.delete(roomId)
    this.store.remove(this.#prefix + roomId)
  }

  #queue(value: RecordValue): void {
    if (this.#closed) return
    // Only bookmark fields travel. Read positions, device credentials and
    // the choice to keep an admission never follow an account.
    if (value.room) {
      // A conference room's end travels too, so the list on another device
      // shows the room ended without having to open it.
      // So does self-destruct, so a device that never opened the room still
      // tidies it away at the end.
      const { roomId, link, name, chatLabel, openedAt, endsAt, destruct, startsAt } = value.room
      value.room = { roomId, link, name, chatLabel, openedAt, readAt: 0, ...(endsAt !== undefined ? { endsAt } : {}), ...(destruct ? { destruct } : {}), ...(startsAt !== undefined ? { startsAt } : {}) }
    }
    // Addressable-event replacement is ordered in whole seconds. A later
    // edit must not lose to the earlier event's id when both happen in one.
    value.at = Math.max(value.at, (Math.floor((this.#records.get(value.roomId)?.at ?? 0) / 1000) + 1) * 1000,
      (Math.floor((this.#pending.get(value.roomId)?.value.at ?? 0) / 1000) + 1) * 1000)
    const d = this.#records.get(value.roomId)?.d ?? this.#pending.get(value.roomId)?.d ?? `${APP}.${crypto.randomUUID()}`
    this.#pending.set(value.roomId, { value, d })
    this.#apply(value)
    this.#persist(value.roomId)
    this.#refreshNow()
    this.#outgoing.add(value.roomId)
    void this.#sendChanges()
  }

  /** A relay may have taken the write just before we went offline. Let
   * lookup see it first. Send the unchanged, signed copy once if missing.
   * Unsigned changes, including refusals, still need an explicit retry. */
  #resumeJournal(): void {
    if (!this.#resume.size || !this.networkEnabled()) return
    for (const [roomId, pending] of this.#resume) {
      const event = pending.event
      if (this.#pending.get(roomId) !== pending || !event || (this.#seen.get(pending.d) ?? -1) >= event.created_at) continue
      if (event.kind !== KIND || event.pubkey !== this.signer.pubkey ||
          event.created_at !== Math.floor(pending.value.at / 1000) ||
          JSON.stringify(event.tags) !== JSON.stringify([['d', pending.d], ['l', APP]]) ||
          !verifyEventUncached(event)) continue
      this.#maintenance.add(roomId)
    }
    this.#resume.clear()
    if (this.#maintenance.size) void this.#sendChanges()
  }

  /**
   * Put back this account's records the relays have lost, once a session.
   * Relays drop events, and devices read different relays: a room left on
   * one relay never reaches a device that does not read it, and nothing else
   * would send it again, because the device holding it counts it published.
   *
   * A record no relay returned at its latest is queued again and counted in
   * what the person is told. Every other record with a signed copy is sent
   * again quietly: the pool passes on one copy of an event, so nothing here
   * says which relays still hold it, and publishing goes to all of them.
   * A signed copy goes back exactly as it was, so a tombstone and the room it
   * removed keep their order and a removal cannot be undone. An older cache
   * without one is signed again at its own time, for the same reason.
   *
   * A lookup that found nothing at all may only mean no relay answered, so
   * it repairs nothing unless the person asked. A relay that never keeps
   * these is sent them again at the next sign-in. True when records were
   * queued, so their outcome is what gets reported.
   */
  #repair(): boolean {
    const force = this.#forceRepair
    this.#forceRepair = false
    if (!this.signer.nip44 || (!this.#seen.size && !force)) return false
    let count = 0
    const resend: Array<{ roomId: string; event: Event }> = []
    for (const [roomId, record] of this.#records) {
      if (this.#pending.has(roomId) || this.#repaired.has(record.d) || (record.room && this.admissions?.defer?.(record.room))) continue
      this.#repaired.add(record.d)
      const { d: _d, id: _id, event, ...value } = record
      if ((this.#seen.get(record.d) ?? -1) >= Math.floor(record.at / 1000)) {
        if (event) resend.push({ roomId, event })
        continue
      }
      this.#pending.set(roomId, { value, d: record.d, ...(event ? { event } : {}) })
      this.#persist(roomId)
      this.#maintenance.add(roomId)
      count++
    }
    void (async () => {
      // One at a time: a burst is what relays rate-limit.
      for (const { roomId, event } of resend) {
        if (this.#closed || !this.networkEnabled()) return
        // A record changed since the lookup has had its newer copy sent.
        if (this.#records.get(roomId)?.id !== event.id || this.#pending.has(roomId)) continue
        await this.relay.publish(event).catch(() => { /* Another relay, or the next sign-in. */ })
      }
    })()
    if (!count) return false
    this.#repairing += count
    void this.#sendChanges()
    return true
  }

  /** How many rooms this account keeps, for the end of a lookup. */
  #upToDate(): string {
    const rooms = [...this.#records.values()].filter(record => record.room).length
    if (!rooms) return 'No room bookmarks were loaded from the configured relays.'
    return `Up to date: ${rooms === 1 ? '1 room' : `${rooms} rooms`} on your account.`
  }

  /** Report how a queued change ended. Later than any lookup already armed. */
  #report(message: string): void {
    this.#reports++
    this.status(message)
  }

  #apply(value: RecordValue): void {
    if (value.room) { rememberRoom(this.rooms, { ...value.room, chatLabel: value.room.chatLabel ?? null }); return }
    const held = knownRoom(this.rooms, value.roomId)
    if (held?.destruct) try { this.admissions?.forgetting?.(held) } catch { /* The room still goes from the list. */ }
    forgetRoom(this.rooms, value.roomId)
  }

  #persist(roomId: string): void {
    this.store.set(this.#prefix + roomId, JSON.stringify({ record: this.#records.get(roomId), pending: this.#pending.get(roomId) }))
  }

  async retry(): Promise<void> {
    if (this.#closed || this.#busy || !this.networkEnabled()) return
    if (!this.#pending.size) {
      // An explicit retry is the person saying the signer has changed, or
      // asking for rooms another device cannot see to be sent again.
      this.#undecryptable.clear()
      this.#refusals = 0
      this.#repaired.clear()
      this.#forceRepair = true
      this.start()
      return
    }
    this.#resume.clear()
    for (const roomId of this.#pending.keys()) this.#maintenance.add(roomId)
    await this.#sendChanges()
  }

  async #sendChanges(): Promise<void> {
    if (this.#closed || this.#busy || !this.networkEnabled()) return
    if (!this.signer.nip44) {
      this.#report('Saved in this browser only. Use a signer with NIP-44 encryption to sync your rooms.')
      return
    }
    this.#busy = true
    try {
      while ((this.#outgoing.size || this.#maintenance.size) && !this.#closed && this.networkEnabled()) {
        const roomId = this.#outgoing.values().next().value ?? this.#maintenance.values().next().value!
        this.#outgoing.delete(roomId)
        this.#maintenance.delete(roomId)
        this.#resume.delete(roomId)
        const pending = this.#pending.get(roomId)
        if (!pending) continue
        const current = () => !this.#closed && this.networkEnabled() && this.#pending.get(roomId) === pending
        this.status(pending.event ? 'Syncing signed room bookmarks…' : 'Saving encrypted room bookmarks… Your signer may ask for approval.')
        let stage: 'encrypt' | 'sign' | 'publish' | 'save' = 'encrypt'
        try {
          if (!pending.event) {
            const content = await this.signer.nip44.encrypt(this.signer.pubkey, JSON.stringify(pending.value))
            if (!current()) continue
            stage = 'sign'
            const template = { kind: KIND, created_at: Math.floor(pending.value.at / 1000), tags: [['d', pending.d], ['l', APP]], content }
            const event = await this.signer.signEvent(template)
            if (!current()) continue
            if (event.pubkey !== this.signer.pubkey || event.kind !== KIND || event.created_at !== template.created_at ||
                event.content !== content || JSON.stringify(event.tags) !== JSON.stringify(template.tags) || !verifyEventUncached(event)) throw new Error('signer changed bookmark')
            pending.event = event
          }
          stage = 'save'
          this.#persist(roomId)
          if (!current()) continue
          stage = 'publish'
          await this.relay.publish(pending.event)
          if (!current()) continue
          stage = 'save'
          const latest = this.#records.get(roomId)
          const published: RecordEntry = { ...pending.value, d: pending.d, id: pending.event.id, event: pending.event }
          // A record put back unchanged, or re-signed at its own time, replaces
          // the copy it restores.
          if (!latest || newer(published, latest) || (latest.d === published.d && Math.floor(latest.at / 1000) === Math.floor(published.at / 1000))) this.#records.set(roomId, published)
          this.#pending.delete(roomId)
          try {
            this.#apply(this.#records.get(roomId)!)
            this.#persist(roomId)
          } catch (error) {
            // The signed journal is still the durable state. Keep exactly
            // that event for recovery instead of declaring everything saved.
            this.#pending.set(roomId, pending)
            throw error
          }
          this.#failures.delete(roomId)
          this.#refreshNow()
        } catch {
          if (current()) this.#failures.set(roomId, stage)
        }
      }
      if (this.#closed || !this.networkEnabled()) return
      if (this.#pending.size) {
        const failed = [...this.#pending.keys()].map(id => this.#failures.get(id))
        const why = failed.includes('encrypt') ? 'Your signer could not encrypt a room bookmark.'
          : failed.includes('sign') ? 'Your signer could not sign a room bookmark.'
          : failed.includes('save') ? 'This device could not save the latest sync status.'
          : failed.includes('publish') ? 'No relay confirmed a room bookmark.'
          : 'Some changes are still on this device only.'
        this.#report(`Saved in this browser, but room sync was not confirmed. ${why} Retry room sync.`)
        return
      }
      this.#report(this.#repairing
        ? `Put back ${this.#repairing === 1 ? '1 room change' : `${this.#repairing} room changes`} your relays had lost. ${this.#upToDate()}`
        : 'Room bookmarks accepted by a relay, encrypted to your Nostr key. Sign in with the same key on another device to find them.')
      this.#repairing = 0
    } finally { this.#busy = false }
  }

  close(): void {
    this.#closed = true
    clearTimeout(this.#roomListRefresh)
    this.#finishLookup?.()
    this.#off?.()
    this.relay.close()
  }
}
