import { DatabaseSync } from 'node:sqlite'
import { constants, closeSync, fstatSync, mkdirSync, openSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { createHash } from 'node:crypto'
import { createAnonymousAdmissionGate, type AdmissionChallenge, type AnonymousAdmissionGrant,
  type AnonymousAdmissionRequest, type AnonymousAdmissionStoreResult } from 'nostr-veil/profiles'
import { parseGroupEvent, isHostName, MAX_GRANT_SECONDS, type GroupEvent, type ParsedGrant } from '../../group-grants.js'
import { NodeRoomRecaps } from './recaps.js'
import { NodeRoomPolls } from './polls.js'
import { HOST_RENEW_SECONDS, NodeHosts } from './hosts.js'
import { NodeRefusal } from './refusal.js'

export { NodeRefusal } from './refusal.js'
export interface NodeRoom { room: string; authority: string; inviter: string; ends?: number; existing?: true }
export interface DeviceAccess { room: string; device: string; expires: number; turn: boolean; read: boolean; write: boolean }
export interface NodeOperation { id: string; room: string; binding: string; phase: string; payload: Record<string, unknown>; result: Record<string, unknown> }
type ChildName = 'spry' | 'shelter' | 'spry-forwarder' | 'forwarder-pending'
type RoomRow = NodeRoom & { state: 'active' | 'closing' }
type VeilPolicy = { startsAt: number; members: string[] }
type VeilAdmissionReceipt = { sessionPubkey: string; expiresAt: number }
const KEY = /^[0-9a-f]{64}$/
/** One-use request markers held at once. Other signers are refused at `others`,
 * the authorities of enrolled rooms at `authorities` and the owner only at `limit`,
 * so a flood of strangers' signed requests can't stop a room's authority revoking
 * access or closing its room, and nobody but the owner can use the owner's last
 * places to manage the node. */
export const NONCES = { limit: 8192, authorities: 7680, others: 7168 }
const SCOPES = new Set(['turn', 'relay-read', 'relay-write'])
const VEIL_CHALLENGE_LIMIT = 256
/** Node-wide limits, whoever opened the rooms. */
const NODE_ROOMS = 32, NODE_DEVICES = 512, NODE_GRANT_RECORDS = 4096, NODE_OPERATIONS = 4096
/** The share of each node-wide limit that rooms opened by hosts may use
 * between them. The rest is always the owner's. */
export const HOST_SHARE = 3 / 4
/** Grant records a hosted room may hold at once, live or revoked and not yet
 * expired, for each device place it has. Bounds admit-and-revoke churn. */
export const HOST_RECORDS_PER_PLACE = 4
/** A small room is still allowed this many, so that replacing a device now
 * and then over a month is never refused. */
export const HOST_RECORDS_FLOOR = 16
const hostShare = (limit: number): number => Math.floor(limit * HOST_SHARE)
function refusal(status: number, code: string): never { throw new NodeRefusal(status, code) }
const hash = (value: string): string => createHash('sha256').update(value).digest('hex')
function canonical(value: unknown): string {
  const sorted = (v: unknown): unknown => v && typeof v === 'object'
    ? Array.isArray(v) ? v.map(sorted) : Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => [k, sorted(v)]))
    : v
  return JSON.stringify(sorted(JSON.parse(JSON.stringify(value))))
}

function veilGate(room: string, endsAt: number, policy: VeilPolicy) {
  return createAnonymousAdmissionGate({ ...policy, audience: `wok-room:${room}`, endsAt })
}

function veilPolicy(room: NodeRoom, value: unknown): string | undefined {
  if (value === undefined) return undefined
  const policy = value as Partial<VeilPolicy> | null
  if (room.ends === undefined || !policy || typeof policy !== 'object' || Array.isArray(policy)
    || Object.keys(policy).some(key => key !== 'startsAt' && key !== 'members')
    || typeof policy.startsAt !== 'number' || !Array.isArray(policy.members)
    || policy.members.length < 2 || policy.members.length > 64
    || !policy.members.every(member => typeof member === 'string' && KEY.test(member))) refusal(400, 'invalid-veil-policy')
  const members = [...policy.members].sort()
  const checked = { startsAt: policy.startsAt, members }
  try { veilGate(room.room, room.ends, checked) } catch { refusal(400, 'invalid-veil-policy') }
  return JSON.stringify(checked)
}

/** Durable authorisation and work records. No room or authority secret enters
 * this store. Network work always happens after a committed transaction. */
export class NodeLedger {
  readonly polls: NodeRoomPolls
  readonly hosts: NodeHosts
  readonly recapPilot: boolean
  readonly collectiveRequests: boolean
  readonly #recaps?: NodeRoomRecaps
  get recaps(): NodeRoomRecaps {
    if (!this.recapPilot || !this.#recaps) refusal(404, 'not-found')
    return this.#recaps
  }
  collectRecaps(): void { this.#recaps?.collect() }
  readonly #db: DatabaseSync
  readonly #guard: DatabaseSync
  readonly #clock: () => number
  readonly #host: string
  readonly #serviceKey: string
  readonly #salt: string
  readonly #maxRooms: number
  readonly #parsed = new Map<string, ParsedGrant>()

  constructor(path: string, options: { host: string; serviceKey: string; salt: string; maxRooms?: number; recapPilot?: boolean; collectiveRequests?: boolean; now?: () => number }) {
    if (!isHostName(options.host) || !KEY.test(options.serviceKey) || !options.salt) throw new Error('Invalid node identity')
    this.#host = options.host; this.#serviceKey = options.serviceKey; this.#salt = options.salt
    this.#maxRooms = options.maxRooms ?? NODE_ROOMS
    if (!Number.isSafeInteger(this.#maxRooms) || this.#maxRooms < 1 || this.#maxRooms > 64) throw new Error('Invalid room limit')
    const clock = options.now ?? (() => Math.floor(Date.now() / 1000))
    this.#clock = () => {
      const now = clock(), floor = Number(this.meta('clock-floor') ?? 0)
      if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(floor) || now < floor - 30) refusal(503, 'node-clock-moved-backwards')
      const current = Math.max(now, floor)
      if (current > floor) this.setMeta('clock-floor', String(current))
      return current
    }
    const directory = dirname(path)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const info = statSync(directory)
    if (!info.isDirectory() || (info.mode & 0o077) !== 0) throw new Error('Node state needs a private directory')
    for (const file of [path, `${path}.writers.sqlite`]) {
      const fd = openSync(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
      try { const info = fstatSync(fd); if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error('Node state needs private regular files') }
      finally { closeSync(fd) }
    }
    const guard = new DatabaseSync(`${path}.writers.sqlite`)
    try { guard.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE') } catch { guard.close(); throw new Error('Node state is already in use') }
    this.#guard = guard
    let db: DatabaseSync
    try { db = new DatabaseSync(path) } catch (error) { guard.close(); throw error }
    this.#db = db
    try {
      const version = Number(db.prepare('PRAGMA user_version').get()?.user_version)
      if (![0, 1, 2, 3, 4, 5].includes(version)) throw new Error('Unsupported node state version')
      db.exec(`PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL; PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY,value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS rooms (room TEXT PRIMARY KEY,authority TEXT NOT NULL,inviter TEXT NOT NULL,ends INTEGER,state TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS grants (id TEXT PRIMARY KEY,room TEXT NOT NULL REFERENCES rooms(room) ON DELETE CASCADE,
          device TEXT NOT NULL,created INTEGER NOT NULL,expiration INTEGER NOT NULL,status TEXT NOT NULL,event TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS floors (room TEXT PRIMARY KEY REFERENCES rooms(room) ON DELETE CASCADE,created INTEGER NOT NULL,event TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS call_forwarders (room TEXT PRIMARY KEY REFERENCES rooms(room) ON DELETE CASCADE,
          device TEXT NOT NULL UNIQUE,scope TEXT NOT NULL UNIQUE);
        CREATE TABLE IF NOT EXISTS children (room TEXT NOT NULL REFERENCES rooms(room) ON DELETE CASCADE,name TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(room,name));
        CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY,room TEXT NOT NULL,binding TEXT NOT NULL,phase TEXT NOT NULL,payload TEXT NOT NULL,result TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS closed (room_hash TEXT PRIMARY KEY,closed_at INTEGER NOT NULL,proof TEXT);
        CREATE TABLE IF NOT EXISTS veil_rooms (room TEXT PRIMARY KEY REFERENCES rooms(room) ON DELETE CASCADE,policy TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS veil_challenges (room TEXT NOT NULL REFERENCES veil_rooms(room) ON DELETE CASCADE,
          device TEXT NOT NULL,id TEXT NOT NULL,expires INTEGER NOT NULL,PRIMARY KEY(room,device));
        CREATE TABLE IF NOT EXISTS veil_admissions (room TEXT NOT NULL REFERENCES veil_rooms(room) ON DELETE CASCADE,
          device TEXT NOT NULL,key_image TEXT NOT NULL,challenge TEXT NOT NULL,expires INTEGER NOT NULL,
          revoked INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(room,device),UNIQUE(room,key_image));
        `)
      // One durable schema step prevents an older daemon interpreting a migrated
      // room as the restricted v1 profile after a restart or rollback.
      if (version < 2) this.#transaction(() => {
        db.exec("ALTER TABLE rooms ADD COLUMN existing INTEGER NOT NULL DEFAULT 0 CHECK(existing IN (0,1)); PRAGMA user_version=2")
      })
      this.polls = new NodeRoomPolls(db, room => this.room(room), this.#clock, run => this.#transaction(run))
      // The first applied host message raises the schema version, so a daemon
      // that predates host grants refuses the database instead of serving a
      // hosted room it could never close for the operator.
      this.hosts = new NodeHosts(db, this.#clock, run => this.#transaction(run), { serviceKey: this.#serviceKey, owner: () => this.meta('owner'),
        label: room => hash(`${this.#salt}:host-room:${room}`).slice(0, 32), devices: room => this.active().filter(g => g.roomId === room).length,
        applied: () => this.#raise(4) })
      const identity = hash(canonical({ host: this.#host, service: this.#serviceKey, salt: this.#salt }))
      const storedIdentity = this.meta('identity')
      if (storedIdentity && storedIdentity !== identity) throw new Error('Node state identity changed')
      this.setMeta('identity', identity)
      this.#clock()
      this.recapPilot = Object.hasOwn(options, 'recapPilot') && options.recapPilot === true
      this.collectiveRequests = this.recapPilot && Object.hasOwn(options, 'collectiveRequests') && options.collectiveRequests === true
      if (this.recapPilot || db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recap_rounds'").get()) {
        this.#recaps = new NodeRoomRecaps(db, this.#serviceKey, this.#clock, run => this.#transaction(run), this.collectiveRequests)
        this.#recaps.retireUnsupported(this.recapPilot)
        this.collectRecaps()
      }
    } catch (error) { db.close(); guard.close(); throw error }
  }
  close(): void { this.#db.close(); this.#guard.close() }
  #transaction<T>(run: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE')
    try { const value = run(); this.#db.exec('COMMIT'); return value }
    catch (error) { this.#db.exec('ROLLBACK'); throw error }
  }
  #raise(version: number): void {
    if (Number(this.#db.prepare('PRAGMA user_version').get()?.user_version) < version) this.#db.exec(`PRAGMA user_version=${version}`)
  }
  meta(key: string): string | undefined { return this.#db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value as string | undefined }
  setMeta(key: string, value: string): void { this.#db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value) }
  prepareDeletion(): void {
    this.#transaction(() => {
      if (this.rooms().length || this.devices().length || this.operations().length) refusal(409, 'close-rooms-before-delete')
      this.setMeta('deleting', '1')
    })
  }
  claimOwner(key: string): void {
    if (this.meta('deleting') === '1') refusal(409, 'node-deleting')
    if (!KEY.test(key) || key === this.#serviceKey) refusal(400, 'invalid-owner')
    this.#transaction(() => { const owner = this.meta('owner'); if (owner && owner !== key) refusal(409, 'node-already-paired'); this.setMeta('owner', key) })
  }
  #roomHash(room: string): string { return hash(`${this.#salt}:${room}`) }
  room(room: string): RoomRow | undefined {
    const row = this.#db.prepare('SELECT * FROM rooms WHERE room=?').get(room)
    return row ? { room: String(row.room), authority: String(row.authority), inviter: String(row.inviter),
      ...(row.ends === null ? {} : { ends: Number(row.ends) }), ...(row.existing === 1 ? { existing: true as const } : {}), state: row.state as RoomRow['state'] } : undefined
  }
  rooms(): RoomRow[] { return (this.#db.prepare('SELECT room FROM rooms ORDER BY room').all() as { room: string }[]).map(r => this.room(r.room)!) }
  /** Private supervisor state. The opaque scope never becomes a room or a relay address. */
  forwarder(room: string): { device: string; scope: string } | undefined {
    const row = this.#db.prepare('SELECT device,scope FROM call_forwarders WHERE room=?').get(room)
    return row && { device: String(row.device), scope: String(row.scope) }
  }
  /** `host` is a signer other than the owner: the room is enrolled under
   * that person's host grant, within its limits, or refused. */
  enrol(room: NodeRoom, admission?: unknown, host?: string, forwarderDevice?: string): void {
    const now = this.#clock()
    if (!KEY.test(room.room) || !KEY.test(room.authority) || room.inviter !== room.authority || room.authority === this.#serviceKey
      || room.existing !== undefined && (room.existing !== true || host !== undefined)
      || room.ends !== undefined && (!Number.isSafeInteger(room.ends) || room.ends <= now || room.ends > now + 30 * 86400)) refusal(400, 'invalid-room')
    if (forwarderDevice !== undefined && (typeof forwarderDevice !== 'string' || !KEY.test(forwarderDevice)
      || room.ends === undefined || host !== undefined || room.existing || admission !== undefined)) refusal(400, 'invalid-forwarder')
    const policy = veilPolicy(room, admission)
    this.#transaction(() => {
      if (this.meta('deleting') === '1') refusal(409, 'node-deleting')
      if (this.#db.prepare('SELECT 1 FROM closed WHERE room_hash=?').get(this.#roomHash(room.room))) {
        // A hosted room's closure says nothing about the room the owner means:
        // whoever enrolled it chose its authority. It never bars the owner.
        if (host !== undefined || !this.hosts.retired(room.room)) refusal(409, 'room-closed')
        this.#db.prepare('DELETE FROM closed WHERE room_hash=?').run(this.#roomHash(room.room))
      }
      const old = this.room(room.room)
      if (old) {
        // The owner is never told a host's room is theirs.
        if (host === undefined && this.hosts.hostOf(room.room) !== undefined) refusal(409, 'room-hosted')
        if (this.forwarder(room.room)?.device !== forwarderDevice) refusal(409, 'room-already-enrolled')
        if (old.authority !== room.authority || old.inviter !== room.inviter || old.ends !== room.ends || old.existing !== room.existing || old.state !== 'active') refusal(409, 'room-already-enrolled')
        if (this.#db.prepare('SELECT policy FROM veil_rooms WHERE room=?').get(room.room)?.policy !== policy) refusal(409, 'room-already-enrolled')
        if (host !== undefined && this.hosts.hostOf(room.room) !== host) refusal(409, 'room-already-enrolled')
        return
      }
      // The host's record of a closed room outlives the node's general marker.
      if (host !== undefined && this.hosts.retired(room.room)) refusal(409, 'room-closed')
      const grant = host === undefined ? undefined : this.hosts.authorise(host, now, true)
      // The id is the owner's from here: a host's old record of it must not outlive this room's own closure.
      if (host === undefined) this.hosts.release(room.room)
      if (host !== undefined && this.hosts.hosted().length >= hostShare(this.#maxRooms)) refusal(429, 'host-node-full')
      const rooms = this.rooms()
      // The paired Spry backend has 64 grant slots. A reserved transport
      // consumes a second slot, never a second room or a larger server limit.
      const reserved = Number(this.#db.prepare('SELECT count(*) AS n FROM call_forwarders').get()?.n)
      if (rooms.length >= this.#maxRooms || rooms.length + reserved + 1 + Number(forwarderDevice !== undefined) > 64)
        refusal(429, 'too-many-rooms')
      if (this.#db.prepare('SELECT 1 FROM call_forwarders WHERE scope=? OR device=?').get(room.room, room.authority))
        refusal(409, 'reserved-forwarder')
      if (forwarderDevice !== undefined && ([this.meta('owner'), this.#serviceKey, room.authority, ...rooms.map(r => r.authority)].includes(forwarderDevice)
        || this.#db.prepare('SELECT 1 FROM call_forwarders WHERE device=?').get(forwarderDevice)
        || this.#db.prepare('SELECT 1 FROM grants WHERE device=? AND expiration>?').get(forwarderDevice, now)))
        refusal(409, 'reserved-forwarder')
      if (this.#db.prepare('SELECT 1 FROM grants WHERE device=? AND expiration>?').get(room.authority, now)) refusal(403, 'authority-is-device')
      this.#db.prepare('INSERT INTO rooms(room,authority,inviter,ends,state,existing) VALUES(?,?,?,?,?,?)')
        .run(room.room, room.authority, room.inviter, room.ends ?? null, 'active', room.existing ? 1 : 0)
      if (forwarderDevice !== undefined) {
        const scope = hash(`${this.#salt}:spry-forwarder-v1:${room.room}`)
        if (this.room(scope)) refusal(409, 'reserved-forwarder')
        this.#db.prepare('INSERT INTO call_forwarders(room,device,scope) VALUES(?,?,?)').run(room.room, forwarderDevice, scope)
        // Earlier supervisors would close only one of the two grants.
        this.#raise(5)
      }
      if (grant !== undefined) this.hosts.addRoom(grant, room.room, now)
      if (policy !== undefined) {
        this.#db.prepare('INSERT INTO veil_rooms(room,policy) VALUES(?,?)').run(room.room, policy)
        // A daemon that predates the gate must refuse this database on rollback.
        this.#raise(3)
      }
    })
  }

  #veilGate(roomId: string, now: number) {
    const room = this.room(roomId)
    if (room?.state !== 'active' || (room.ends !== undefined && room.ends <= now)) refusal(403, 'veil-admission-refused')
    const row = this.#db.prepare('SELECT policy FROM veil_rooms WHERE room=?').get(roomId)
    if (!row) refusal(404, 'veil-not-enabled')
    if (room.ends === undefined) refusal(403, 'veil-admission-refused')
    return veilGate(roomId, room.ends, JSON.parse(String(row.policy)) as VeilPolicy)
  }

  issueVeilChallenge(room: string, device: string, resume = false): AdmissionChallenge | VeilAdmissionReceipt {
    const now = this.#clock(), gate = this.#veilGate(room, now)
    if (resume) {
      const previous = this.#db.prepare('SELECT expires,revoked FROM veil_admissions WHERE room=? AND device=?').get(room, device)
      if (previous?.revoked === 1) refusal(409, 'veil-admission-unavailable')
      if (typeof previous?.expires === 'number' && previous.expires > now) return { sessionPubkey: device, expiresAt: previous.expires }
    }
    let challenge: AdmissionChallenge
    try { challenge = gate.createChallenge(device, now) } catch { return refusal(403, 'veil-admission-refused') }
    return this.#transaction(() => {
      this.#db.prepare('DELETE FROM veil_challenges WHERE room=? AND expires<=?').run(room, now)
      const count = this.#db.prepare('SELECT count(*) AS n FROM veil_challenges WHERE room=? AND device<>?').get(room, device)
      if (Number(count?.n) >= VEIL_CHALLENGE_LIMIT) refusal(429, 'veil-challenge-limit')
      this.#db.prepare(`INSERT INTO veil_challenges(room,device,id,expires) VALUES(?,?,?,?)
        ON CONFLICT(room,device) DO UPDATE SET id=excluded.id,expires=excluded.expires`).run(room, device, challenge.id, challenge.expiresAt)
      return challenge
    })
  }

  async admitVeil(room: string, device: string, value: unknown): Promise<VeilAdmissionReceipt> {
    const now = this.#clock(), gate = this.#veilGate(room, now)
    const request = value as AnonymousAdmissionRequest | null | undefined
    if (request?.challenge?.applicantPubkey !== device) refusal(403, 'veil-admission-refused')
    const result = await gate.admit(request, (challenge, grant) => this.#commitVeil(room, device, challenge, grant), now)
    if (result.admitted) return { sessionPubkey: result.grant.sessionPubkey, expiresAt: result.grant.expiresAt }
    if (result.reason === 'store-unavailable') return refusal(503, 'veil-store-unavailable')
    if (result.reason === 'challenge-unavailable' || result.reason === 'already-admitted' || result.reason === 'revoked') {
      return refusal(409, 'veil-admission-unavailable')
    }
    return refusal(403, 'veil-admission-refused')
  }

  #commitVeil(room: string, device: string, challenge: Readonly<AdmissionChallenge>, grant: AnonymousAdmissionGrant): AnonymousAdmissionStoreResult {
    return this.#transaction(() => {
      const now = this.#clock()
      if (grant.sessionPubkey !== device || challenge.expiresAt <= now || this.room(room)?.state !== 'active') return 'challenge-unavailable'
      const previous = this.#db.prepare('SELECT device,key_image,challenge,revoked FROM veil_admissions WHERE room=? AND (device=? OR key_image=?)')
        .all(room, device, grant.keyImage)
      if (previous.some(row => row.revoked === 1)) return 'revoked'
      if (previous.length) {
        const same = previous.length === 1 && previous[0]!.device === device && previous[0]!.key_image === grant.keyImage
        if (!same) return 'already-admitted'
        if (previous[0]!.challenge === challenge.id) return 'admitted'
      }
      const issued = this.#db.prepare('DELETE FROM veil_challenges WHERE room=? AND device=? AND id=? AND expires>?')
        .run(room, device, challenge.id, now)
      if (issued.changes !== 1) return 'challenge-unavailable'
      // A fresh proof of the original binding can recover a response after the
      // first challenge expires. The existing device, slot and expiry are kept.
      this.#db.prepare(`INSERT INTO veil_admissions(room,device,key_image,challenge,expires) VALUES(?,?,?,?,?)
        ON CONFLICT(room,device) DO UPDATE SET challenge=excluded.challenge`)
        .run(room, device, grant.keyImage, challenge.id, grant.expiresAt)
      return 'admitted'
    })
  }
  apply(value: unknown): { changed: boolean; room: string } {
    if (this.meta('deleting') === '1') refusal(409, 'node-deleting')
    const now = this.#clock()
    const verdict = parseGroupEvent(value, { now, servers: [this.#host] })
    if (!verdict.ok) refusal(verdict.status, `grant-${verdict.reason}`)
    const event = verdict.parsed
    if (event.type === 'grant') this.#parsed.set(event.event.id, event)
    if (this.#parsed.size > 4096) this.#parsed.clear()
    const result = this.#transaction(() => {
      const room = this.room(event.roomId)
      if (!room || room.authority !== event.signer) refusal(403, 'room-authority-required')
      if (room.ends !== undefined && room.ends <= now) refusal(403, 'room-ended')
      const floor = this.#db.prepare('SELECT created,event FROM floors WHERE room=?').get(event.roomId)
      if (event.type === 'reset') {
        if (event.expiration !== event.createdAt + MAX_GRANT_SECONDS) refusal(400, 'reset-lifetime')
        if (floor && JSON.parse(String(floor.event)).id === event.event.id) return { changed: false, room: event.roomId }
        if (floor && event.createdAt <= Number(floor.created)) refusal(409, 'stale-reset')
        this.#db.prepare('INSERT INTO floors(room,created,event) VALUES(?,?,?) ON CONFLICT(room) DO UPDATE SET created=excluded.created,event=excluded.event')
          .run(event.roomId, event.createdAt, JSON.stringify(event.event))
      } else {
        if (floor && event.createdAt <= Number(floor.created)) refusal(409, 'reset-covers-grant')
        if (room.state !== 'active' && event.status === 'active') refusal(409, 'room-closing')
        if (event.scopes.some(scope => !SCOPES.has(scope))) refusal(400, 'unsupported-node-scope')
        if ([this.meta('owner'), this.#serviceKey, ...this.rooms().map(r => r.authority)].includes(event.device)) refusal(403, 'protected-key')
        if (this.#db.prepare('SELECT 1 FROM grants WHERE device=? AND room<>? AND expiration>?').get(event.device, event.roomId, now)) refusal(403, 'device-belongs-to-another-room')
        if (event.status === 'active') {
          const reserved = this.#db.prepare('SELECT room FROM call_forwarders WHERE device=?').get(event.device)
          if (reserved && (reserved.room !== event.roomId || event.scopes.length !== 1 || event.scopes[0] !== 'turn'))
            refusal(403, 'forwarder-turn-only')
          if (this.hosts.blocked(event.device)) refusal(403, 'key-blocked')
          if (!this.active().some(g => g.roomId === event.roomId && g.device === event.device)) {
            this.hosts.admitDevice(event.roomId, now)
            const hosted = new Set(this.hosts.hosted())
            if (hosted.has(event.roomId) && this.active().filter(g => hosted.has(g.roomId)).length >= hostShare(NODE_DEVICES)) refusal(429, 'host-node-full')
          }
          const admission = this.#db.prepare(`SELECT a.expires FROM veil_rooms v
            LEFT JOIN veil_admissions a ON a.room=v.room AND a.device=? AND a.revoked=0 WHERE v.room=?`).get(event.device, event.roomId)
          if (admission && (typeof admission.expires !== 'number' || admission.expires <= now || event.expiration > admission.expires)) {
            refusal(403, 'veil-admission-required')
          }
        }
        const old = this.#db.prepare('SELECT * FROM grants WHERE id=?').get(event.grantId)
        if (old) {
          const prior = JSON.parse(String(old.event)) as GroupEvent
          if (prior.id === event.event.id) return { changed: false, room: event.roomId }
          if (old.room !== event.roomId || old.device !== event.device) refusal(409, 'grant-id-rebound')
          if (event.createdAt <= Number(old.created)) refusal(409, 'stale-grant')
          if (old.status === 'revoked' && event.status === 'active') refusal(409, 'grant-revoked')
          if (event.status === 'active' && this.hosts.places(event.roomId, now) !== undefined && now < (this.hosts.renewedAt(event.grantId) ?? -Infinity) + HOST_RENEW_SECONDS) refusal(429, 'host-renewal-limit')
          const parsed = parseGroupEvent(prior)
          if (!parsed.ok || parsed.parsed.type !== 'grant') refusal(503, 'stored-grant-invalid')
          if (event.status === 'revoked' && (event.expiration < Number(old.expiration)
            || JSON.stringify(event.scopes.slice().sort()) !== JSON.stringify(parsed.parsed.scopes.slice().sort()))) refusal(409, 'revocation-tags-changed')
          // Older clients saved a newer confirmation even when the room end
          // prevented extension. Accept only those unchanged rights at that end,
          // so their durable journal can recover without extending access.
          const cappedConfirmation = room.ends !== undefined && event.expiration === room.ends && event.expiration === Number(old.expiration)
            && JSON.stringify(event.scopes.slice().sort()) === JSON.stringify(parsed.parsed.scopes.slice().sort())
          if (event.status === 'active' && event.expiration <= Number(old.expiration) && !cappedConfirmation) refusal(409, 'renewal-must-extend')
        }
        if (event.status === 'active' && this.active().some(g => g.roomId === event.roomId && g.device === event.device && g.grantId !== event.grantId)) refusal(409, 'device-already-granted')
        if (!old && Number(this.#db.prepare('SELECT count(*) AS n FROM grants').get()?.n) >= NODE_GRANT_RECORDS) refusal(429, 'grant-record-limit')
        const places = old ? undefined : this.hosts.places(event.roomId, now)
        // A room whose grant is revoked or ended only waits to be closed: it takes no new record.
        if (places === 0) refusal(403, 'host-grant-revoked')
        if (places !== undefined) {
          // Only a record with a new id counts: renewing or revoking one already held adds none.
          if (Number(this.#db.prepare('SELECT count(*) AS n FROM grants WHERE room=?').get(event.roomId)?.n) >= Math.max(HOST_RECORDS_FLOOR, HOST_RECORDS_PER_PLACE * places)) refusal(429, 'host-guest-limit')
          const hosted = new Set(this.hosts.hosted())
          if ((this.#db.prepare('SELECT room FROM grants').all() as { room: string }[]).filter(row => hosted.has(row.room)).length >= hostShare(NODE_GRANT_RECORDS)) refusal(429, 'host-node-full')
        }
        this.#db.prepare('INSERT INTO grants(id,room,device,created,expiration,status,event) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET created=excluded.created,expiration=excluded.expiration,status=excluded.status,event=excluded.event')
          .run(event.grantId, event.roomId, event.device, event.createdAt, event.expiration, event.status, JSON.stringify(event.event))
        if (event.status === 'active' && this.hosts.places(event.roomId, now) !== undefined) this.hosts.renewed(event.grantId, now)
        if (event.status === 'revoked') this.#db.prepare('UPDATE veil_admissions SET revoked=1 WHERE room=? AND device=?').run(event.roomId, event.device)
        const active = this.active()
        if (active.length > NODE_DEVICES || active.filter(g => g.roomId === event.roomId).length > 256) refusal(429, 'device-limit')
      }
      if (event.type === 'reset' || event.status === 'revoked') this.#recaps?.cancel(event.roomId)
      return { changed: true, room: event.roomId }
    })
    if (event.type === 'reset' || event.status === 'revoked') this.#recaps?.checkpoint()
    return result
  }
  active(): ParsedGrant[] {
    const now = this.#clock()
    const rows = this.#db.prepare(`SELECT g.event FROM grants g JOIN rooms r ON r.room=g.room LEFT JOIN floors f ON f.room=g.room
      LEFT JOIN veil_rooms v ON v.room=g.room LEFT JOIN veil_admissions a ON a.room=v.room AND a.device=g.device
      WHERE g.status='active' AND g.expiration>? AND (r.ends IS NULL OR r.ends>?) AND (f.created IS NULL OR g.created>f.created)
      AND (v.room IS NULL OR (a.revoked=0 AND a.expires>?))
      AND NOT EXISTS (SELECT 1 FROM host_blocks b WHERE b.key=g.device AND b.state='blocked') ORDER BY g.room,g.device`).all(now, now, now)
    return rows.map(row => {
      const raw = JSON.parse(String(row.event)) as GroupEvent
      const cached = this.#parsed.get(raw.id)
      if (cached) return structuredClone(cached)
      const verdict = parseGroupEvent(raw)
      if (!verdict.ok || verdict.parsed.type !== 'grant') return refusal(503, 'stored-grant-invalid')
      this.#parsed.set(raw.id, verdict.parsed)
      return structuredClone(verdict.parsed)
    })
  }
  devices(): DeviceAccess[] {
    return this.active().map(g => ({ room: g.roomId, device: g.device, expires: Math.min(g.expiration, this.room(g.roomId)?.ends ?? Infinity),
      turn: g.scopes.includes('turn'), read: g.scopes.includes('relay-read'), write: g.scopes.includes('relay-write') }))
  }
  /** Return only this device's signed revocation, never another member list. */
  revocation(room: string, device: string, grantId: string): GroupEvent | undefined {
    const row = this.#db.prepare("SELECT event FROM grants WHERE id=? AND room=? AND device=? AND status='revoked'").get(grantId, room, device)
    return row ? JSON.parse(String(row.event)) : undefined
  }
  reset(room: string): GroupEvent | undefined {
    const row = this.#db.prepare('SELECT event FROM floors WHERE room=?').get(room)
    return row ? JSON.parse(String(row.event)) : undefined
  }
  consumeNonce(id: string, until: number, signer: string): void {
    this.#transaction(() => {
      const now = this.#clock()
      this.#db.exec('CREATE TABLE IF NOT EXISTS nonces(id TEXT PRIMARY KEY,expiration INTEGER NOT NULL)')
      this.#db.prepare('DELETE FROM nonces WHERE expiration<?').run(now)
      if (this.#db.prepare('SELECT 1 FROM nonces WHERE id=?').get(id)) refusal(409, 'request-replayed')
      const cap = signer === this.meta('owner') ? NONCES.limit
        : this.#db.prepare('SELECT 1 FROM rooms WHERE authority=?').get(signer) ? NONCES.authorities : NONCES.others
      if (Number(this.#db.prepare('SELECT count(*) AS n FROM nonces').get()?.n) >= cap) refusal(429, 'request-limit')
      this.#db.prepare('INSERT INTO nonces(id,expiration) VALUES(?,?)').run(id, until)
    })
  }
  collect(): void {
    this.collectRecaps()
    const now = this.#clock()
    this.#transaction(() => {
      this.#db.prepare('DELETE FROM grants WHERE expiration<=?').run(now)
      this.#db.prepare('DELETE FROM veil_challenges WHERE expires<=?').run(now)
      this.polls.collect(now)
      this.hosts.collect(now)
      this.#db.prepare('DELETE FROM floors WHERE created+?<?').run(MAX_GRANT_SECONDS + 30, now)
      // A room the node closed itself has no proof to drop: the mark that says so stays as long as the record.
      this.#db.prepare("UPDATE closed SET proof=NULL WHERE closed_at+?<? AND proof IS NOT '{\"keep\":true}'").run(30 * 86400, now)
      // Keep the opaque anti-replay marker for the longest possible signed grant.
      this.#db.prepare('DELETE FROM closed WHERE closed_at+?<?').run(MAX_GRANT_SECONDS + 30, now)
      this.#db.prepare("DELETE FROM operations WHERE phase='done' AND json_extract(result,'$.completedAt')+?<?").run(30 * 86400, now)
    })
    this.#parsed.clear()
  }
  child(room: string, name: ChildName): Record<string, unknown> | undefined {
    const row = this.#db.prepare('SELECT value FROM children WHERE room=? AND name=?').get(room, name)
    return row ? JSON.parse(String(row.value)) : undefined
  }
  setChild(room: string, name: ChildName, value: Record<string, unknown>): void {
    this.#db.prepare('INSERT INTO children(room,name,value) VALUES(?,?,?) ON CONFLICT(room,name) DO UPDATE SET value=excluded.value').run(room, name, JSON.stringify(value))
  }
  /** `own` marks a close the node began itself (a room's end, or a hosted
   * room the node must close). It is never refused for want of room in the
   * table: a node that cannot close a room cannot withdraw a host. */
  beginOperation(id: string, room: string, payload: Record<string, unknown>, own = false): NodeOperation {
    if (!/^[0-9a-f]{32}$/.test(id)) refusal(400, 'invalid-operation')
    const result = this.#transaction(() => {
      const binding = hash(canonical({ room, payload }))
      const old = this.operation(id)
      if (old) { if (old.binding !== binding) refusal(409, 'operation-rebound'); return old }
      if (!this.room(room)) refusal(404, 'room-not-found')
      const hosted = this.hosts.places(room, this.#clock()) !== undefined
      if (!own) {
        if (Number(this.#db.prepare('SELECT count(*) AS n FROM operations').get()?.n) >= NODE_OPERATIONS) refusal(429, 'operation-limit')
        if (hosted && this.hosts.operations() >= hostShare(NODE_OPERATIONS)) refusal(429, 'host-node-full')
      }
      if (this.operations().some(op => op.room === room)) refusal(409, 'room-already-closing')
      this.#recaps?.cancel(room)
      this.#db.prepare("UPDATE rooms SET state='closing' WHERE room=?").run(room)
      this.#db.prepare("INSERT INTO operations(id,room,binding,phase,payload,result) VALUES(?,?,?,'publishing',?,'{}')").run(id, room, binding, JSON.stringify(payload))
      if (hosted) this.hosts.operation(id, own)
      return this.operation(id)!
    })
    this.#recaps?.checkpoint()
    return result
  }
  /** The node is closing a hosted room its keeper had begun to close. The
   * keeper's wait is cut short: access ends now, and nothing more is published. */
  hasten(id: string): void { this.#db.prepare("UPDATE operations SET phase='teardown' WHERE id=? AND phase IN ('publishing','draining')").run(id) }
  operation(id: string): NodeOperation | undefined {
    const row = this.#db.prepare('SELECT * FROM operations WHERE id=?').get(id)
    return row ? { id: String(row.id), room: String(row.room), binding: String(row.binding), phase: String(row.phase), payload: JSON.parse(String(row.payload)), result: JSON.parse(String(row.result)) } : undefined
  }
  operations(): NodeOperation[] { return this.#db.prepare("SELECT id FROM operations WHERE phase<>'done' ORDER BY id").all().map(row => this.operation(String(row.id))!) }
  advance(id: string, phase: string, result: Record<string, unknown>): void { this.#db.prepare('UPDATE operations SET phase=?,result=? WHERE id=?').run(phase, JSON.stringify(result), id) }
  /** Erase identifying records before publishing a completion receipt. An
   * interrupted WAL checkpoint remains an erasing operation and is retryable. */
  eraseRoom(id: string, proof: Record<string, unknown> | undefined): void {
    const operation = this.operation(id)
    if (!operation) refusal(404, 'operation-not-found')
    if (operation.phase === 'erasing' || operation.phase === 'done') return
    this.#transaction(() => {
      this.#db.prepare('INSERT OR IGNORE INTO closed(room_hash,closed_at,proof) VALUES(?,?,?)').run(this.#roomHash(operation.room), this.#clock(), proof ? JSON.stringify(proof) : null)
      this.#db.prepare('DELETE FROM rooms WHERE room=?').run(operation.room)
      this.hosts.closed(operation.room, this.#clock())
      this.#db.prepare("UPDATE operations SET room='',phase='erasing',payload='{}' WHERE id=?").run(id)
    })
  }
  finishErasure(id: string, receipt: Record<string, unknown>): void {
    if (this.operation(id)?.phase !== 'erasing') refusal(409, 'erasure-not-ready')
    const checkpoint = this.#db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
    if (Number(checkpoint?.busy) !== 0) refusal(503, 'erasure-pending')
    this.advance(id, 'done', receipt)
    // Nobody was ever given the id of a close the node began on a hosted room.
    if (this.hosts.forgettable(id)) this.#db.prepare('DELETE FROM operations WHERE id=?').run(id)
  }
  closedProof(room: string): Record<string, unknown> | undefined {
    const row = this.#db.prepare('SELECT closed_at,proof FROM closed WHERE room_hash=?').get(this.#roomHash(room))
    return row ? { closedAt: Number(row.closed_at), proof: row.proof === null ? null : JSON.parse(String(row.proof)) } : undefined
  }
}
