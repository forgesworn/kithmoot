import type { DatabaseSync } from 'node:sqlite'
import { verifyEvent, type Event } from 'nostr-tools/pure'
import { NodeRefusal } from './refusal.js'

/** Host grants: see docs/kithmoot-node-hosts.md. The node's
 * owner names people who may enrol rooms here, within limits. Nothing in
 * this store names a guest, and no room or authority secret enters it. */
export const HOST_GRANT_KIND = 27670
export const HOST_BLOCK_KIND = 27671
export const HOST_CLOSE_KIND = 27675
export const HOST_GRACE_SECONDS = 604800
export const HOST_MAX_SECONDS = 366 * 86400
export const HOST_MAX_GRANTS = 16
/** Rooms one grant may open in any 24 hours: this many times its `rooms`,
 * and never fewer than the floor. Bounds what opening and ending rooms over
 * and over can cost the node. */
export const HOST_ROOMS_A_DAY = 4
export const HOST_ROOMS_A_DAY_FLOOR = 8
/** A device in a hosted room may have its room grant renewed this often and
 * no oftener. Each renewal costs the node a write to the call relay, from a
 * budget every room shares. */
export const HOST_RENEW_SECONDS = 300
const MAX_STORAGE = 1099511627776
const KEEP_RECORDS = 400 * 86400
const RECORD_LIMIT = 1024

export type HostReason = 'stale' | 'malformed' | 'revoked' | 'conflict' | 'too_many' | 'expiry_too_long' | 'expired' | 'not_allowed' | 'unknown_room'
export interface HostAnswer { v: 1; status: 'applied' | 'refused'; grant?: string; p?: string; room?: string; rev?: number; reason?: HostReason }
export type HostState = 'active' | 'grace' | 'ended' | 'revoked'
export interface HostGrant { grant: string; host: string; rev: number; state: HostState; rooms?: number; guests?: number; storage?: number; expiration?: number }
export interface HostReport {
  v: 1; keep: string
  grants: (HostGrant & { open: { id: string; guests: number }[] })[]
  blocks: { p: string; rev: number }[]
}
type GrantRow = { id: string; host: string; rev: number; state: 'active' | 'revoked'; rooms: number | null; guests: number | null; storage: number | null; expiration: number | null; updated: number }

const KEY = /^[0-9a-f]{64}$/
const ID = /^[0-9a-f]{32}$/
const refuse = (status: number, code: string): never => { throw new NodeRefusal(status, code) }
function whole(value: string | undefined, min: number, max: number): number | undefined {
  if (value === undefined || !/^(?:0|[1-9][0-9]{0,15})$/.test(value)) return undefined
  const number = Number(value)
  return Number.isSafeInteger(number) && number >= min && number <= max ? number : undefined
}

export class NodeHosts {
  #used: boolean
  constructor(private readonly db: DatabaseSync, private readonly clock: () => number, private readonly transaction: <T>(run: () => T) => T,
    private readonly node: { serviceKey: string; owner: () => string | undefined; label: (room: string) => string; devices: (room: string) => number; applied: () => void }) {
    db.exec(`CREATE TABLE IF NOT EXISTS host_grants (id TEXT PRIMARY KEY,host TEXT NOT NULL,rev INTEGER NOT NULL,state TEXT NOT NULL,
        rooms INTEGER,guests INTEGER,storage INTEGER,expiration INTEGER,updated INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS host_grants_host ON host_grants(host);
      CREATE TABLE IF NOT EXISTS host_rooms (label TEXT PRIMARY KEY,grant_id TEXT NOT NULL,room TEXT NOT NULL,state TEXT NOT NULL,closed INTEGER,opened INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS host_rooms_state ON host_rooms(state);
      CREATE INDEX IF NOT EXISTS host_rooms_grant ON host_rooms(grant_id,opened);
      CREATE TABLE IF NOT EXISTS host_operations (id TEXT PRIMARY KEY,own INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS host_renewals (id TEXT PRIMARY KEY,at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS host_rooms_room ON host_rooms(room);
      CREATE TABLE IF NOT EXISTS host_blocks (key TEXT PRIMARY KEY,rev INTEGER NOT NULL,state TEXT NOT NULL);`)
    this.#used = !!db.prepare('SELECT 1 FROM host_grants UNION ALL SELECT 1 FROM host_blocks LIMIT 1').get()
  }
  /** Hosting is on once the node's owner has sent it a host message. Until
   * then the node refuses strangers exactly as it did before. */
  get enabled(): boolean { return this.#used }
  /** The operator is the node's paired owner, and nobody else. */
  operator(key: string): boolean { return key === this.node.owner() }
  blocked(key: string): boolean { return !!this.db.prepare("SELECT 1 FROM host_blocks WHERE key=? AND state='blocked'").get(key) }
  /** A closing operation on a hosted room. One the node began itself is known
   * to nobody, so it is forgotten when it finishes; one a room's keeper asked
   * for is kept as any other and counted against the hosts' share. */
  operation(id: string, own: boolean): void { this.db.prepare('INSERT OR IGNORE INTO host_operations(id,own) VALUES(?,?)').run(id, own ? 1 : 0) }
  operations(): number { return Number(this.db.prepare('SELECT count(*) AS n FROM host_operations').get()?.n) }
  holds(id: string): boolean { return !!this.db.prepare('SELECT 1 FROM host_operations WHERE id=?').get(id) }
  forgettable(id: string): boolean { return !!this.db.prepare('SELECT 1 FROM host_operations WHERE id=? AND own=1').get(id) }
  /** Whether this room id was once a hosted room here that has since closed. */
  retired(room: string): boolean { return !!this.db.prepare("SELECT 1 FROM host_rooms WHERE label=? AND state='closed'").get(this.node.label(room)) }
  #row(id: string): GrantRow | undefined { return this.db.prepare('SELECT * FROM host_grants WHERE id=?').get(id) as GrantRow | undefined }
  #state(row: GrantRow, now: number): HostState {
    if (row.state === 'revoked') return 'revoked'
    return now < row.expiration! ? 'active' : now < row.expiration! + HOST_GRACE_SECONDS ? 'grace' : 'ended'
  }
  #live(row: GrantRow, now: number): boolean { return ['active', 'grace'].includes(this.#state(row, now)) }
  #view(row: GrantRow, now: number): HostGrant {
    const state = this.#state(row, now)
    return { grant: row.id, host: row.host, rev: row.rev, state,
      ...(state === 'revoked' ? {} : { rooms: row.rooms!, guests: row.guests!, storage: row.storage!, expiration: row.expiration! }) }
  }
  #open(grant: string): { label: string; room: string }[] {
    return this.db.prepare("SELECT label,room FROM host_rooms WHERE grant_id=? AND state<>'closed' ORDER BY label").all(grant) as { label: string; room: string }[]
  }

  /** One operator message. A message that is understood and not applied is
   * answered, never thrown: only a request the node cannot read at all throws. */
  apply(actor: string, value: unknown): HostAnswer {
    if (!this.enabled && !this.operator(actor)) refuse(404, 'not-found')
    const event = value as Event | null
    if (!event || typeof event !== 'object' || Array.isArray(event) || Object.keys(event).length !== 7
      || ![HOST_GRANT_KIND, HOST_BLOCK_KIND, HOST_CLOSE_KIND].includes(event.kind) || event.content !== ''
      || typeof event.pubkey !== 'string' || !Number.isSafeInteger(event.created_at) || !Array.isArray(event.tags) || event.tags.length > 16) refuse(400, 'invalid-request')
    if (event!.pubkey !== actor || !this.operator(actor)) refuse(403, 'operator-required')
    const now = this.clock()
    if (event!.created_at > now + 300 || !verifyEvent(event!)) refuse(400, 'invalid-request')
    const tags = new Map<string, string>()
    let wellFormed = true
    for (const tag of event!.tags) {
      if (!Array.isArray(tag) || tag.length !== 2 || tag.some(v => typeof v !== 'string') || tags.has(tag[0]!)) { wellFormed = false; break }
      tags.set(tag[0]!, tag[1]!)
    }
    const exactly = (names: string[]): boolean => wellFormed && tags.size === names.length && names.every(name => tags.has(name))
    return this.transaction(() => {
      const answer = event!.kind === HOST_GRANT_KIND ? this.#grant(tags, exactly, now)
        : event!.kind === HOST_BLOCK_KIND ? this.#block(tags, exactly) : this.#close(tags, exactly, now)
      if (answer.status === 'applied') { this.#used = true; this.node.applied() }
      return answer
    })
  }

  #grant(tags: Map<string, string>, exactly: (names: string[]) => boolean, now: number): HostAnswer {
    const id = tags.get('grant'), host = tags.get('p'), rev = whole(tags.get('rev'), 1, Number.MAX_SAFE_INTEGER), state = tags.get('state')
    const identity = { ...(id !== undefined && ID.test(id) ? { grant: id } : {}), ...(rev === undefined ? {} : { rev }) }
    const no = (reason: HostReason, held?: number): HostAnswer => ({ v: 1, status: 'refused', ...identity, ...(held === undefined ? {} : { rev: held }), reason })
    if (id === undefined || !ID.test(id) || host === undefined || !KEY.test(host) || rev === undefined || state !== 'active' && state !== 'revoked'
      || !exactly(state === 'revoked' ? ['keep', 'grant', 'p', 'rev', 'state'] : ['keep', 'grant', 'p', 'rev', 'state', 'rooms', 'guests', 'storage', 'expiration'])) return no('malformed')
    if (tags.get('keep') !== this.node.serviceKey) return no('not_allowed')
    const rooms = whole(tags.get('rooms'), 1, 20), guests = whole(tags.get('guests'), 1, 200), storage = whole(tags.get('storage'), 0, MAX_STORAGE)
    const expiration = whole(tags.get('expiration'), 0, Number.MAX_SAFE_INTEGER)
    if (state === 'active' && (rooms === undefined || guests === undefined || storage === undefined || expiration === undefined)) return no('malformed')
    const old = this.#row(id)
    if (old && old.host !== host) return no('conflict', old.rev)
    if (old?.state === 'revoked') return state === 'revoked' ? { v: 1, status: 'applied', grant: id, rev: old.rev } : no('revoked', old.rev)
    if (old && rev <= old.rev) {
      const same = rev === old.rev && state === 'active' && old.rooms === rooms && old.guests === guests && old.storage === storage && old.expiration === expiration
      return same ? { v: 1, status: 'applied', grant: id, rev: old.rev } : no('stale', old.rev)
    }
    if (state === 'active') {
      if (host === this.node.serviceKey || this.operator(host)) return no('not_allowed')
      if (expiration! <= now) return no('expired')
      if (expiration! > now + HOST_MAX_SECONDS + 300) return no('expiry_too_long')
      const others = (this.db.prepare("SELECT * FROM host_grants WHERE state='active' AND id<>?").all(id) as GrantRow[]).filter(row => this.#live(row, now))
      if (others.some(row => row.host === host)) return no('conflict')
      if (others.length >= HOST_MAX_GRANTS) return no('too_many')
    }
    if (!old && Number(this.db.prepare('SELECT count(*) AS n FROM host_grants').get()?.n) >= RECORD_LIMIT) return no('too_many')
    this.db.prepare(`INSERT INTO host_grants(id,host,rev,state,rooms,guests,storage,expiration,updated) VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET rev=excluded.rev,state=excluded.state,rooms=excluded.rooms,guests=excluded.guests,
        storage=excluded.storage,expiration=excluded.expiration,updated=excluded.updated`)
      .run(id, host, rev, state, rooms ?? null, guests ?? null, storage ?? null, expiration ?? null, now)
    return { v: 1, status: 'applied', grant: id, rev }
  }

  #block(tags: Map<string, string>, exactly: (names: string[]) => boolean): HostAnswer {
    const key = tags.get('p'), rev = whole(tags.get('rev'), 1, Number.MAX_SAFE_INTEGER), state = tags.get('state')
    const identity = { ...(key !== undefined && KEY.test(key) ? { p: key } : {}), ...(rev === undefined ? {} : { rev }) }
    const no = (reason: HostReason, held?: number): HostAnswer => ({ v: 1, status: 'refused', ...identity, ...(held === undefined ? {} : { rev: held }), reason })
    if (key === undefined || !KEY.test(key) || rev === undefined || state !== 'blocked' && state !== 'clear' || !exactly(['keep', 'p', 'rev', 'state'])) return no('malformed')
    if (tags.get('keep') !== this.node.serviceKey || this.operator(key) || key === this.node.serviceKey) return no('not_allowed')
    const old = this.db.prepare('SELECT rev,state FROM host_blocks WHERE key=?').get(key) as { rev: number; state: string } | undefined
    if (old && rev <= old.rev) return rev === old.rev && state === old.state ? { v: 1, status: 'applied', p: key, rev: old.rev } : no('stale', old.rev)
    if (!old && Number(this.db.prepare('SELECT count(*) AS n FROM host_blocks').get()?.n) >= RECORD_LIMIT) return no('too_many')
    this.db.prepare('INSERT INTO host_blocks(key,rev,state) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET rev=excluded.rev,state=excluded.state').run(key, rev, state)
    return { v: 1, status: 'applied', p: key, rev }
  }

  #close(tags: Map<string, string>, exactly: (names: string[]) => boolean, now: number): HostAnswer {
    const id = tags.get('grant'), label = tags.get('room')
    const identity = { ...(id !== undefined && ID.test(id) ? { grant: id } : {}), ...(label !== undefined && ID.test(label) ? { room: label } : {}) }
    const no = (reason: HostReason): HostAnswer => ({ v: 1, status: 'refused', ...identity, reason })
    if (id === undefined || !ID.test(id) || label === undefined || !ID.test(label) || !exactly(['keep', 'grant', 'room'])) return no('malformed')
    if (tags.get('keep') !== this.node.serviceKey) return no('not_allowed')
    const row = this.db.prepare('SELECT state FROM host_rooms WHERE label=? AND grant_id=?').get(label, id)
    if (!row) return no('unknown_room')
    if (row.state === 'open') this.db.prepare("UPDATE host_rooms SET state='closing',closed=? WHERE label=?").run(now, label)
    return { v: 1, status: 'applied', grant: id, room: label }
  }

  /** The grant this host may enrol under, or a refusal that says why not.
   * With `another`, inside the enrolling transaction, the host must also have
   * a place left for a room they do not already hold. */
  authorise(host: string, now: number, another = false): string {
    if (this.blocked(host)) refuse(403, 'key-blocked')
    const rows = this.db.prepare('SELECT * FROM host_grants WHERE host=? ORDER BY updated DESC').all(host) as GrantRow[]
    const active = rows.find(row => this.#state(row, now) === 'active')
    if (!active) refuse(403, rows.some(row => this.#state(row, now) !== 'revoked') ? 'host-grant-expired' : rows.length ? 'host-grant-revoked' : 'host-grant-required')
    if (another && this.#open(active!.id).length >= active!.rooms!) refuse(429, 'host-room-limit')
    if (another && Number(this.db.prepare('SELECT count(*) AS n FROM host_rooms WHERE grant_id=? AND opened>?').get(active!.id, now - 86400)?.n)
      >= Math.max(HOST_ROOMS_A_DAY_FLOOR, HOST_ROOMS_A_DAY * active!.rooms!)) refuse(429, 'host-room-limit')
    return active!.id
  }
  addRoom(grant: string, room: string, now: number): void {
    this.db.prepare("INSERT INTO host_rooms(label,grant_id,room,state,opened) VALUES(?,?,?,'open',?)").run(this.node.label(room), grant, room, now)
  }
  /** The host whose grant covers this enrolled room, if it is a hosted one. */
  hostOf(room: string): string | undefined {
    const row = this.db.prepare("SELECT g.host FROM host_rooms r JOIN host_grants g ON g.id=r.grant_id WHERE r.room=? AND r.state<>'closed'").get(room)
    return row ? String(row.host) : undefined
  }
  /** Every room open here under a host grant. */
  hosted(): string[] { return (this.db.prepare("SELECT room FROM host_rooms WHERE state<>'closed'").all() as { room: string }[]).map(row => row.room) }
  /** The device places a hosted room has: its guests and one more. None once
   * its grant is revoked or ended, when the room only waits to be closed.
   * Not a hosted room: undefined. */
  places(room: string, now: number): number | undefined {
    const row = this.db.prepare("SELECT g.* FROM host_rooms r JOIN host_grants g ON g.id=r.grant_id WHERE r.room=? AND r.state<>'closed'").get(room) as GrantRow | undefined
    return row ? this.#live(row, now) ? row.guests! + 1 : 0 : undefined
  }
  /** When the node last took a room grant for a hosted room's device, by its
   * own clock: the date a grant carries is the signer's to choose. */
  renewedAt(grant: string): number | undefined { const row = this.db.prepare('SELECT at FROM host_renewals WHERE id=?').get(grant); return row ? Number(row.at) : undefined }
  renewed(grant: string, now: number): void { this.db.prepare('INSERT INTO host_renewals(id,at) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET at=excluded.at').run(grant, now) }
  /** The owner has taken this room id for a room of their own: the host's record of it goes. */
  release(room: string): void { this.db.prepare("DELETE FROM host_rooms WHERE label=? AND state='closed'").run(this.node.label(room)) }
  /** A room grant for a device not yet in a hosted room. Renewals and
   * revocations of devices already in are not checked here. */
  admitDevice(room: string, now: number): void {
    const row = this.db.prepare("SELECT g.* FROM host_rooms r JOIN host_grants g ON g.id=r.grant_id WHERE r.room=? AND r.state<>'closed'").get(room) as GrantRow | undefined
    if (!row) return
    if (this.#state(row, now) !== 'active') refuse(403, row.state === 'revoked' ? 'host-grant-revoked' : 'host-grant-expired')
    if (this.node.devices(room) >= row.guests! + 1) refuse(429, 'host-guest-limit')
  }
  /** Rooms the node must close now: asked for by the operator, under a
   * revoked grant, or past the seven days after a grant's expiry. */
  due(now: number): string[] {
    return (this.db.prepare(`SELECT r.room FROM host_rooms r JOIN host_grants g ON g.id=r.grant_id
      WHERE r.state<>'closed' AND (r.state='closing' OR g.state='revoked' OR g.expiration+?<=?) ORDER BY r.label`).all(HOST_GRACE_SECONDS, now) as { room: string }[]).map(row => row.room)
  }
  /** The room is gone from this node, whoever closed it. Its id is forgotten;
   * the label stays so it is never issued again and a repeat close is applied. */
  closed(room: string, now: number): void {
    this.db.prepare("UPDATE host_rooms SET state='closed',closed=?,room='' WHERE room=?").run(now, room)
  }
  report(actor: string): HostReport {
    if (!this.operator(actor)) refuse(this.enabled ? 403 : 404, this.enabled ? 'operator-required' : 'not-found')
    const now = this.clock()
    const grants = (this.db.prepare('SELECT * FROM host_grants ORDER BY updated DESC,id').all() as GrantRow[]).map(row => ({ ...this.#view(row, now),
      open: this.#open(row.id).map(room => ({ id: room.label, guests: Math.max(0, this.node.devices(room.room) - 1) })) }))
    const blocks = (this.db.prepare("SELECT key,rev FROM host_blocks WHERE state='blocked' ORDER BY key").all() as { key: string; rev: number }[]).map(row => ({ p: row.key, rev: row.rev }))
    return { v: 1, keep: this.node.serviceKey, grants, blocks }
  }
  /** What a host may learn about their own grant. It names nobody else. */
  mine(actor: string): { v: 1; state: 'active' | 'grace'; rooms: number; guests: number; expiration: number; open: number } {
    if (!this.enabled) refuse(404, 'not-found')
    const now = this.clock()
    const row = (this.db.prepare('SELECT * FROM host_grants WHERE host=? ORDER BY updated DESC').all(actor) as GrantRow[]).find(candidate => this.#live(candidate, now))
    if (!row || this.blocked(actor)) return refuse(404, 'host-grant-required')
    return { v: 1, state: this.#state(row, now) as 'active' | 'grace', rooms: row.rooms!, guests: row.guests!, expiration: row.expiration!, open: this.#open(row.id).length }
  }
  collect(now: number): void {
    this.db.prepare("DELETE FROM host_rooms WHERE state='closed' AND closed+?<?").run(KEEP_RECORDS, now)
    this.db.prepare('DELETE FROM host_operations WHERE id NOT IN (SELECT id FROM operations)').run()
    this.db.prepare('DELETE FROM host_renewals WHERE id NOT IN (SELECT id FROM grants)').run()
    // An active message is refused once its own expiry has passed, so a
    // revocation this old can no longer be undone by a delayed one.
    this.db.prepare(`DELETE FROM host_grants WHERE NOT EXISTS (SELECT 1 FROM host_rooms r WHERE r.grant_id=host_grants.id)
      AND ((state='revoked' AND updated+?<?) OR (state='active' AND expiration+?<?))`).run(KEEP_RECORDS, now, HOST_GRACE_SECONDS + KEEP_RECORDS, now)
  }
}
