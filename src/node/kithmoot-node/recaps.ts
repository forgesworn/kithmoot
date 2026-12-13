import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Event } from 'nostr-tools/pure'
import type { Contribution } from 'nostr-veil/proof'
import { pollHex } from '../../veil-room-poll.js'
import { collective, recap, recapRule, requestActions, requestBinding, usesCollectiveProtocol,
  RECAP_MEMBERS, RECAP_SECONDS, type RequestAction } from '../../veil-requests.js'
import { NodeRefusal } from './refusal.js'

const LEASE = 60
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
function refuse(status: number, code: string): never { throw new NodeRefusal(status, code) }

type Round = { id: string; room: string; proposal: string; proof: string | null; expires: number; lease: number }
type Policy = { startsAt: number; members: string[] }
type Collector = {
  open(envelope: string, proposal: Event, members: string[], protocol: typeof recap, action: RequestAction): Contribution
  sign(proposal: Event, members: string[], offers: Contribution[], now: number, protocol: typeof recap, action: RequestAction): Event
}

type Results = Partial<Record<RequestAction, { proof: Event; handled: boolean }>>

// Legacy rows hold one event or NULL. The signed proposal selects the
// decoder, so existing pilot databases need no schema change.
function results(row: Round): Results {
  return row.proof ? JSON.parse(row.proof) : {}
}
function choiceFor(proposal: Event, id: string) {
  return requestActions.find(choice => collective.subject(proposal, choice.id) === id)
}

/** The node sees individual offers. The room sees only completed proofs.
 * Pending contributions stay sealed on disk, with no session or transport data. */
export class NodeRoomRecaps {
  constructor(private readonly db: DatabaseSync, private readonly serviceKey: string, private readonly clock: () => number,
    private readonly transaction: <T>(run: () => T) => T, private readonly multiple: boolean) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS recap_rounds (
        id TEXT PRIMARY KEY,room TEXT NOT NULL UNIQUE REFERENCES veil_rooms(room) ON DELETE CASCADE,
        binding TEXT NOT NULL UNIQUE,proposal TEXT NOT NULL,lease INTEGER NOT NULL,expires INTEGER NOT NULL,proof TEXT);
      CREATE TABLE IF NOT EXISTS recap_offers (
        round TEXT NOT NULL REFERENCES recap_rounds(id) ON DELETE CASCADE,image TEXT NOT NULL,envelope TEXT NOT NULL,
        PRIMARY KEY(round,image));
      CREATE TABLE IF NOT EXISTS recap_stopped (digest TEXT PRIMARY KEY,expires INTEGER NOT NULL);`)
  }

  /** Called inside the transaction that invalidates this room or round. */
  cancel(room: string): void {
    const row = this.db.prepare('SELECT id,expires FROM recap_rounds WHERE room=?').get(room)
    if (!row) return
    this.db.prepare('INSERT INTO recap_stopped(digest,expires) VALUES(?,?)').run(digest(room + row.id), row.expires)
    this.db.prepare('DELETE FROM recap_rounds WHERE room=?').run(room)
    this.requireCheckpoint()
  }

  private requireCheckpoint(): void {
    this.db.exec("INSERT OR REPLACE INTO meta(key,value) VALUES('recap-checkpoint','pending')")
  }

  /** secure_delete clears freed cells, but previous pages may still be in the WAL.
   * Retain a durable retry marker until a truncating checkpoint succeeds. */
  checkpoint(): boolean {
    if (!this.db.prepare("SELECT 1 FROM meta WHERE key='recap-checkpoint'").get()) return true
    if (Number(this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy) !== 0) return false
    this.db.exec("DELETE FROM meta WHERE key='recap-checkpoint'")
    return true
  }

  /** A disabled node still owns the cleanup of any earlier pilot. Retain
   * the stop digests until expiry so a quick re-enable cannot revive it. */
  retireUnsupported(recapEnabled: boolean): void {
    if (recapEnabled && this.multiple) return
    this.transaction(() => {
      for (const row of this.db.prepare('SELECT room,proposal FROM recap_rounds').all()) {
        if (!recapEnabled || usesCollectiveProtocol(JSON.parse(String(row.proposal)))) this.cancel(String(row.room))
      }
    })
  }

  collect(): void {
    const now = this.clock()
    this.transaction(() => {
      const expired = this.db.prepare('SELECT room FROM recap_rounds WHERE lease<=?').all(now)
      for (const row of expired) this.cancel(String(row.room))
      // Stop digests can outlive their rounds. Commit the retry marker with
      // their deletion so a crash cannot leave old pages without a checkpoint.
      const removed = this.db.prepare('DELETE FROM recap_stopped WHERE expires<=?').run(now)
      if (removed.changes > 0) this.requireCheckpoint()
    })
    this.checkpoint()
  }

  private eligible(room: string, now: number, actor?: string) {
    const row = this.db.prepare(`SELECT authority,ends,policy FROM rooms JOIN veil_rooms USING(room)
      WHERE room=? AND state='active' AND ends>?`).get(room, now)
    if (!row || actor !== undefined && row.authority !== actor) refuse(403, 'recap-unavailable')
    const policy: Policy = JSON.parse(String(row.policy))
    if (policy.members.length !== RECAP_MEMBERS || policy.startsAt > now) refuse(403, 'recap-unavailable')
    return { authority: String(row.authority), ends: Number(row.ends), members: policy.members }
  }

  manage(actor: string, value: Record<string, unknown>) {
    const { room, action, id } = value
    if (!pollHex(room)) refuse(400, 'invalid-request')
    this.collect()
    const now = this.clock()
    const { authority, ends, members } = this.eligible(room, now, actor)
    const current = this.db.prepare('SELECT * FROM recap_rounds WHERE room=?').get(room) as Round | undefined
    if (action === 'open') {
      let proposal: Event, binding: string
      try {
        const protocol = this.multiple && usesCollectiveProtocol(value.proposal) ? collective : recap
        binding = protocol.proposalBinding(value.proposal)
        proposal = protocol.read(value.proposal, { room, authority, members, serviceKey: this.serviceKey, binding }, now)
      } catch { return refuse(400, 'invalid-recap-proposal') }
      if (current?.id === proposal.id) return { id: current.id }
      if (current || this.db.prepare('SELECT 1 FROM recap_rounds WHERE binding=?').get(binding)
        || this.db.prepare('SELECT 1 FROM recap_stopped WHERE digest=?').get(digest(room + proposal.id))) refuse(409, 'recap-unavailable')
      const expires = proposal.created_at + RECAP_SECONDS
      if (expires > ends) refuse(409, 'recap-window')
      this.db.prepare('INSERT INTO recap_rounds(id,room,binding,proposal,lease,expires) VALUES(?,?,?,?,?,?)')
        .run(proposal.id, room, binding, JSON.stringify(proposal), Math.min(now + LEASE, expires), expires)
      return { id: proposal.id }
    }
    if (!pollHex(id)) refuse(400, 'invalid-request')
    if (action === 'close') {
      if (current?.id === id) this.transaction(() => this.cancel(room))
      else if (!this.db.prepare('SELECT 1 FROM recap_stopped WHERE digest=?').get(digest(room + id))) {
        // A cancelled POST can still arrive after the keeper's stop. Without
        // the proposal, retain only a room-bound marker for one full window.
        if (Number(this.db.prepare('SELECT count(*) AS n FROM recap_stopped').get()?.n) >= 4096) refuse(429, 'recap-limit')
        this.db.prepare('INSERT INTO recap_stopped(digest,expires) VALUES(?,?)').run(digest(room + id), now + RECAP_SECONDS)
      }
      if (!this.checkpoint()) refuse(503, 'erasure-pending')
      return { id }
    }
    if (action === 'handle' && this.multiple) {
      // Only one keeper tab may claim a completed prompt. Keep neither
      // their decision nor the text of any draft on the node.
      if (!current || !current.proof) refuse(409, 'request-unavailable')
      const proposal = JSON.parse(current.proposal) as Event
      const choice = usesCollectiveProtocol(proposal) && choiceFor(proposal, id)
      const completed = results(current)
      const result = choice && completed[choice.id]
      if (!result || result.handled) refuse(409, 'request-unavailable')
      result.handled = true
      const updated = this.db.prepare('UPDATE recap_rounds SET proof=? WHERE id=? AND proof=? AND lease>?')
        .run(JSON.stringify(completed), current.id, current.proof, this.clock())
      if (!updated.changes) refuse(409, 'request-unavailable')
      return { id }
    }
    if (action !== 'renew') refuse(400, 'invalid-request')
    if (current?.id !== id || current.lease <= now) refuse(409, 'recap-unavailable')
    this.db.prepare('UPDATE recap_rounds SET lease=? WHERE id=?').run(Math.min(now + LEASE, current.expires), id)
    return { id }
  }

  private lookup(ticket: string) {
    const row = this.db.prepare('SELECT * FROM recap_rounds WHERE binding=?').get(requestBinding(ticket)) as Round | undefined
    if (!row) refuse(404, 'recap-not-found')
    const now = this.clock()
    if (row.lease <= now) {
      this.collect()
      refuse(404, 'recap-not-found')
    }
    const { members } = this.eligible(row.room, now)
    return { row, members, proposal: JSON.parse(row.proposal) as Event }
  }

  view(ticket: string) {
    const { proposal, row } = this.lookup(ticket)
    if (usesCollectiveProtocol(proposal)) return { proposal, results: results(row) }
    return { proposal, ...(row.proof ? { proof: JSON.parse(row.proof) as Event } : {}) }
  }

  offer(ticket: string, id: string, envelope: string, collector: Collector) {
    const { row, members, proposal } = this.lookup(ticket)
    const multi = usesCollectiveProtocol(proposal)
    const protocol = multi ? collective : recap
    const choice = multi ? choiceFor(proposal, id) : row.id === id ? recapRule : undefined
    if (!choice) refuse(404, 'recap-not-found')
    const { id: action, target } = choice
    const open = (sealed: string) => collector.open(sealed, proposal, members, protocol, action)
    let contribution: Contribution
    try { contribution = open(envelope) }
    catch { return refuse(400, 'invalid-recap-offer') }
    // Scope the stored digest to its subject. All offers still cascade
    // with the one window. There are at most 14 envelopes to inspect.
    const prefix = multi ? id + ':' : ''
    const keyImage = contribution.keyImage.toLowerCase(), image = prefix + digest(keyImage)
    // All work is synchronous under the ledger's exclusive writer guard.
    // A slow signature check still has to finish before the lease lapses.
    return this.transaction(() => {
      const now = this.clock()
      if (now >= row.lease) refuse(404, 'recap-not-found')
      const receipt = { accepted: true, keyImage }
      const previous = this.db.prepare('SELECT image,envelope FROM recap_offers WHERE round=?').all(row.id)
        .filter(item => String(item.image).startsWith(prefix))
      if (previous.some(item => item.image === image)) return receipt
      const completed = multi ? results(row) : undefined
      if ((completed ? completed[action] : row.proof) || previous.length >= target) refuse(409, 'recap-complete')
      if (previous.length === target - 1) {
        const offers = previous.map(item => open(String(item.envelope)))
        const proof = collector.sign(proposal, members, [...offers, contribution], now, protocol, action)
        if (completed) completed[action] = { proof, handled: false }
        if (this.clock() >= row.lease) refuse(404, 'recap-not-found')
        this.db.prepare('UPDATE recap_rounds SET proof=? WHERE id=?').run(JSON.stringify(completed ?? proof), row.id)
      }
      this.db.prepare('INSERT INTO recap_offers(round,image,envelope) VALUES(?,?,?)').run(row.id, image, envelope)
      return receipt
    })
  }
}
