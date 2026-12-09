import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { getEventHash, type Event } from 'nostr-tools/pure'
import { createAdvisoryVote, type RecordedAdvisoryBallot } from 'nostr-veil/profiles'
import { verifyEventUncached } from '../../verify.js'
import { pollHex, readPollBallot, readPollCircle, readPollMotion, VEIL_POLL_RETENTION,
  type VeilPollCounts, type VeilPollPhase, type VeilPollView } from '../../veil-room-poll.js'
import type { NodeRoom } from './ledger.js'
import { NodeRefusal } from './refusal.js'

type PollRow = {
  id: string; room: string; motion: string; members: string; ticket: string
  opens: number; closes: number; quorum: number; draft: string | null; tally: string | null
}
type LiveRoom = NodeRoom & { state: 'active' | 'closing' }
const refuse = (status: number, code: string): never => { throw new NodeRefusal(status, code) }
const MAX_POLLS_PER_ROOM = 32

/** The ballot store has no participant, device or network identity column. */
export class NodeRoomPolls {
  constructor(private readonly db: DatabaseSync, private readonly room: (id: string) => LiveRoom | undefined,
    private readonly clock: () => number, private readonly transaction: <T>(run: () => T) => T) {
    db.exec(
      'CREATE TABLE IF NOT EXISTS veil_polls (id TEXT PRIMARY KEY, room TEXT NOT NULL REFERENCES rooms(room) ON DELETE CASCADE,' +
      ' motion TEXT NOT NULL, members TEXT NOT NULL, ticket TEXT NOT NULL, opens INTEGER NOT NULL, closes INTEGER NOT NULL,' +
      ' quorum INTEGER NOT NULL, draft TEXT, tally TEXT);' +
      'CREATE INDEX IF NOT EXISTS veil_polls_room ON veil_polls(room);' +
      'CREATE TABLE IF NOT EXISTS veil_ballots (poll TEXT NOT NULL REFERENCES veil_polls(id) ON DELETE CASCADE,' +
      ' image TEXT NOT NULL, choice INTEGER NOT NULL CHECK(choice IN (0,1)), receipt TEXT NOT NULL, PRIMARY KEY(poll,image));',
    )
  }

  collect(now: number): void {
    this.db.prepare('DELETE FROM veil_polls WHERE closes<=?').run(now - VEIL_POLL_RETENTION)
  }

  manage(actor: string, value: Record<string, unknown>) {
    if (!pollHex(value.room)) return refuse(400, 'invalid-request')
    const room = this.liveRoom(value.room, this.clock())
    if (!room || actor !== room.authority) return refuse(403, 'room-authority-required')
    if (value.action === 'open') return this.open(room, value.motion, value.members)
    if (value.action === 'list') {
      const now = this.clock()
      const rows = this.db.prepare('SELECT * FROM veil_polls WHERE room=? AND closes>? ORDER BY opens DESC, id')
        .all(room.room, now - VEIL_POLL_RETENTION) as PollRow[]
      return { now, polls: rows.map(row => ({ id: row.id, question: (JSON.parse(row.motion) as Event).content,
        closesAt: row.closes, phase: this.phase(row, now), ticket: row.ticket })) }
    }
    if (value.action !== 'prepare' && value.action !== 'publish' || !pollHex(value.poll)) return refuse(400, 'invalid-request')
    const row = this.lookup(value.poll, this.clock())
    if (!row || row.room !== room.room) return refuse(404, 'poll-not-found')
    return value.action === 'prepare' ? this.prepare(row) : this.publish(row, value.tally, actor)
  }

  view(id: string, ticket: unknown): VeilPollView {
    const now = this.clock(), row = this.lookup(id, now)
    if (!row || ticket !== undefined && !this.matchesTicket(row, ticket)) return refuse(404, 'poll-not-found')
    const motion = JSON.parse(row.motion) as Event
    return {
      poll: row.id,
      question: motion.content,
      closesAt: row.closes,
      phase: this.phase(row, now),
      ...(row.tally ? { counts: this.counts(row.id) } : {}),
      ...(ticket === undefined ? {} : { motion, members: JSON.parse(row.members) as string[],
        ...(row.tally ? { tally: JSON.parse(row.tally) as Event } : {}) }),
    }
  }

  async cast(id: string, ticket: unknown, value: unknown) {
    const now = this.clock(), row = this.lookup(id, now)
    if (!row || !this.matchesTicket(row, ticket)) return refuse(404, 'poll-not-found')
    if (now < row.opens || now >= row.closes) return refuse(409, 'poll-closed')
    const members = JSON.parse(row.members) as string[], contribution = readPollBallot(value, members.length)
    if (!contribution) return refuse(400, 'invalid-ballot')
    const vote = this.vote(row)
    const result = await vote.acceptBallot(contribution, (receipt, closes) => this.transaction(() => {
      const receivedAt = this.clock()
      if (receivedAt >= closes || !this.liveRoom(row.room, receivedAt)) return false
      const choice = receipt.contribution.metrics.rank
      const previous = this.db.prepare('SELECT choice FROM veil_ballots WHERE poll=? AND image=?').get(id, receipt.contribution.keyImage)
      if (previous) return previous.choice === choice
      this.db.prepare('INSERT INTO veil_ballots(poll,image,choice,receipt) VALUES(?,?,?,?)')
        .run(id, receipt.contribution.keyImage, choice, JSON.stringify({ ...receipt, receivedAt }))
      return true
    }), now)
    if (result.accepted) return result
    if (result.reason === 'invalid-ballot') return refuse(400, 'invalid-ballot')
    if (result.reason === 'ballot-store-unavailable') return refuse(503, 'poll-store-unavailable')
    if (this.clock() >= row.closes || !this.liveRoom(row.room, this.clock())) return refuse(409, 'poll-closed')
    return refuse(409, 'ballot-already-cast')
  }

  private open(room: LiveRoom, rawMotion: unknown, members: unknown) {
    let config, circle
    try {
      config = readPollMotion(rawMotion, room.authority)
      circle = readPollCircle(members)
      createAdvisoryVote(config.motion, circle, room.authority)
    } catch { return refuse(400, 'invalid-poll') }
    const { motion, opensAt, closesAt, quorum } = config, now = this.clock()
    const previous = this.lookup(motion.id, now)
    if (previous) {
      if (previous.room !== room.room) return refuse(409, 'poll-already-exists')
      return { poll: motion.id }
    }
    if (opensAt < now - 60 || opensAt > now || closesAt <= now || closesAt >= (room.ends ?? Infinity)) return refuse(400, 'invalid-poll-window')
    return this.transaction(() => {
      this.collect(now)
      const count = this.db.prepare('SELECT count(*) AS n FROM veil_polls WHERE room=?').get(room.room)
      if (Number(count?.n) >= MAX_POLLS_PER_ROOM) return refuse(429, 'poll-limit')
      this.db.prepare('INSERT INTO veil_polls(id,room,motion,members,ticket,opens,closes,quorum) VALUES(?,?,?,?,?,?,?,?)')
        .run(motion.id, room.room, JSON.stringify(motion), JSON.stringify(circle.members), randomBytes(32).toString('hex'), opensAt, closesAt, quorum)
      return { poll: motion.id }
    })
  }

  private prepare(row: PollRow) {
    const now = this.clock()
    if (now < row.closes || this.counts(row.id).turnout < row.quorum) return refuse(409, 'poll-tally-unavailable')
    if (row.tally) return refuse(409, 'poll-already-counted')
    if (row.draft) return { template: JSON.parse(row.draft) }
    const ballots = this.db.prepare('SELECT receipt FROM veil_ballots WHERE poll=? ORDER BY image').all(row.id)
      .map(item => JSON.parse(String(item.receipt)) as RecordedAdvisoryBallot)
    const template = this.vote(row).buildTally(ballots, now)
    this.db.prepare('UPDATE veil_polls SET draft=? WHERE id=?').run(JSON.stringify(template), row.id)
    return { template }
  }

  private publish(row: PollRow, raw: unknown, authority: string) {
    const tally = raw as Event | null
    if (!tally || tally.pubkey !== authority || !verifyEventUncached(tally)) return refuse(400, 'invalid-poll-tally')
    if (row.tally) {
      if ((JSON.parse(row.tally) as Event).id !== tally.id) return refuse(409, 'poll-already-counted')
      return { published: true }
    }
    // The event must be the exact result generated from the frozen ballot store.
    if (!row.draft || getEventHash({ ...JSON.parse(row.draft), pubkey: authority }) !== tally.id) return refuse(400, 'invalid-poll-tally')
    const { id, sig, kind, pubkey, created_at, content, tags } = tally
    this.db.prepare('UPDATE veil_polls SET tally=?, draft=NULL WHERE id=?')
      .run(JSON.stringify({ id, sig, kind, pubkey, created_at, content, tags }), row.id)
    return { published: true }
  }

  private vote(row: PollRow) {
    const motion = JSON.parse(row.motion) as Event
    return createAdvisoryVote(motion, readPollCircle(JSON.parse(row.members)), motion.pubkey)
  }

  private counts(id: string): VeilPollCounts {
    const counts = this.db.prepare('SELECT count(*) AS turnout, coalesce(sum(choice),0) AS ayes FROM veil_ballots WHERE poll=?').get(id)!
    const turnout = Number(counts.turnout), ayes = Number(counts.ayes)
    return { ayes, noes: turnout - ayes, turnout }
  }

  private phase(row: PollRow, now: number): VeilPollPhase {
    if (row.tally) return 'counted'
    if (now < row.closes) return 'open'
    return this.counts(row.id).turnout >= row.quorum ? 'closed' : 'no-quorum'
  }

  private matchesTicket(row: PollRow, ticket: unknown): boolean {
    return pollHex(ticket) && timingSafeEqual(Buffer.from(ticket, 'hex'), Buffer.from(row.ticket, 'hex'))
  }

  private lookup(id: string, now: number): PollRow | undefined {
    const row = this.db.prepare('SELECT * FROM veil_polls WHERE id=? AND closes>?').get(id, now - VEIL_POLL_RETENTION) as PollRow | undefined
    return row && this.liveRoom(row.room, now) ? row : undefined
  }

  private liveRoom(id: string, now: number): LiveRoom | undefined {
    const room = this.room(id)
    return room?.state === 'active' && (room.ends ?? Infinity) > now ? room : undefined
  }
}
