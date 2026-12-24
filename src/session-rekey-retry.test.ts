import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { SimRelay, SimTransport } from '../test/sim-relay.js'
import { RoomSession, type EpochConflict, type PrimaryRoomSessionOptions } from './session.js'
import { localIdentity } from './identity.js'
import { encodeRekeyEvent, generateEpochSecret } from './epoch.js'
import { KINDS } from './kinds.js'
import { markNothingKept } from './publish-outcome.js'

const NOW = 1_800_000_000
const SECRET = new Uint8Array(32).fill(23)
const isRekey = (event: Event) => event.kind === KINDS.ROOM_REKEY || event.kind === KINDS.ROOM_REKEY_SHARD

const open: RoomSession[] = []
afterEach(async () => { await Promise.all(open.splice(0).map((s) => s.leave())) })

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0))
}

/** A relay connection whose publishes can fail in the two ways that matter:
 *  the relay never had the event, or it kept it and the answer was lost. */
class FlakyTransport extends SimTransport {
  /** Refuse these: nothing reaches the relay. */
  refuse: (event: Event) => boolean = () => false
  /** Keep these on the relay, but report a failure. */
  loseAck: (event: Event) => boolean = () => false
  /** Lose these on the way, with no answer either. */
  lose: (event: Event) => boolean = () => false
  /** Hold back these of the relay's deliveries, as a slow relay does. */
  lag: (event: Event) => boolean = () => false
  readonly #late: (() => void)[] = []

  override async publish(event: Event): Promise<void> {
    if (this.refuse(event)) throw markNothingKept(new Error('relay refused it'))
    if (!this.lose(event)) await super.publish(event)
    if (this.lose(event) || this.loseAck(event)) throw new Error('no relay answered in time')
  }

  override subscribe(...[filters, onEvent, onEose]: Parameters<SimTransport['subscribe']>): () => void {
    return super.subscribe(filters, (event) => {
      if (this.lag(event)) this.#late.push(() => onEvent(event))
      else onEvent(event)
    }, onEose)
  }

  catchUp(): void {
    this.lag = () => false
    for (const deliver of this.#late.splice(0)) deliver()
  }
}

/** A keeper and `others` members, all in the room. `large` makes the room's
 *  member list long enough that a rekey no longer fits in one event. */
async function room(others: number, opts: { large?: boolean; desks?: boolean; commitRekey?: (event: Event) => Promise<void> } = {}) {
  const relay = new SimRelay()
  const authoritySk = generateSecretKey()
  const authority = getPublicKey(authoritySk)
  const conflicts: EpochConflict[] = []
  const wire = new FlakyTransport(relay)
  const session = (name: string, transport: SimTransport, more: Partial<PrimaryRoomSessionOptions> = {}) => {
    const s = new RoomSession({
      transport, secret: SECRET, identity: localIdentity(generateSecretKey()), deviceSk: generateSecretKey(), name,
      now: () => NOW, announceJitterMs: 0, authority, epochSettleMs: 0,
      // Unless asked for, nobody is handed a key they missed: what a rekey did is what shows.
      memberEpochDesk: opts.desks === true, memberEpochJitterMs: 20, onEpochConflict: (c) => conflicts.push(c), ...more,
    })
    open.push(s)
    return s
  }
  const keeper = session('Keeper', wire, opts.commitRekey ? { commitRekey: opts.commitRekey } : {})
  const members = Array.from({ length: others }, (_, i) => session(`Member ${i}`, new SimTransport(relay)))
  for (const s of [keeper, ...members]) await s.join([], {})
  await settle()
  if (opts.large) for (let i = 0; i < 560; i++) keeper.letIn(getPublicKey(generateSecretKey()))
  const sent = (kind: number = KINDS.ROOM_REKEY) => relay.published.filter((e) => e.kind === kind)
  return { relay, authoritySk, authority, keeper, members, wire, conflicts, sent, session }
}

const keyOf = (s: RoomSession) => `${s.epoch}:${Buffer.from(s.epochKeys().key).toString('hex')}`
const keys = (sessions: RoomSession[]) => [...new Set(sessions.map(keyOf))]

describe('a rekey whose sending fails', () => {
  it('sends the parts of a split rekey before the event that names them', async () => {
    const { authoritySk, keeper, members, relay } = await room(12, { large: true })
    await keeper.rekey({ authoritySk })
    await settle()
    const kinds = relay.published.filter(isRekey).map((e) => e.kind)
    expect(kinds.length).toBeGreaterThan(1)
    expect(kinds.at(-1)).toBe(KINDS.ROOM_REKEY)
    expect(kinds.filter((k) => k === KINDS.ROOM_REKEY)).toHaveLength(1)
    expect(keys([keeper, ...members])).toHaveLength(1)
    expect(keeper.epoch).toBe(1)
  }, 30_000)

  it('moves nobody when a part is refused, and everybody to one key on the retry', async () => {
    const { authoritySk, keeper, members, wire, conflicts } = await room(12, { large: true })
    const gone = members.pop()!
    const before = keyOf(keeper)
    wire.refuse = (e) => e.kind === KINDS.ROOM_REKEY_SHARD
    await expect(keeper.rekey({ authoritySk, removed: [gone.participant] })).rejects.toThrow('relay refused it')
    await settle()
    // Before the retry, and even if there never is one.
    expect(keys([keeper, ...members, gone])).toEqual([before])
    wire.refuse = () => false
    await keeper.rekey({ authoritySk, removed: [gone.participant] })
    await settle()
    expect(keeper.epoch).toBe(1)
    expect(keys([keeper, ...members])).toHaveLength(1)
    expect(gone.epoch).toBe(0)
    expect(conflicts).toEqual([])
  }, 30_000)

  it('commits a rekey to a durable owner only once its parts are out', async () => {
    const committed: number[] = []
    const { authoritySk, keeper, members, wire, relay } = await room(12, {
      large: true, commitRekey: async (event) => { committed.push(relay.published.filter(isRekey).length); relay.publish(event) },
    })
    wire.refuse = (e) => e.kind === KINDS.ROOM_REKEY_SHARD
    await expect(keeper.rekey({ authoritySk })).rejects.toThrow('relay refused it')
    // Nothing was committed, so there is no state to reopen: the room goes on.
    expect(committed).toEqual([])
    wire.refuse = () => false
    await keeper.rekey({ authoritySk })
    await settle()
    expect(committed).toEqual([relay.published.filter((e) => e.kind === KINDS.ROOM_REKEY_SHARD).length])
    expect(committed[0]).toBeGreaterThan(0)
    expect(keeper.epoch).toBe(1)
    expect(keys([keeper, ...members])).toHaveLength(1)
  }, 30_000)

  it('counts a rekey a relay handed back as sent, whatever the answer said', async () => {
    const { authoritySk, keeper, members, wire, conflicts, sent } = await room(2)
    wire.loseAck = (e) => e.kind === KINDS.ROOM_REKEY
    const notice = await keeper.rekey({ authoritySk, removed: [members[1]!.participant] })
    await settle()
    expect(notice.epoch).toBe(1)
    expect(sent()).toHaveLength(1)
    expect(keys([keeper, members[0]!])).toHaveLength(1)
    expect(keeper.behind).toBe(false)
    expect(conflicts).toEqual([])
  })

  it('sends the same rekey again on a retry, so a kept copy is not a second key', async () => {
    const { authoritySk, keeper, members, wire, conflicts, sent } = await room(2)
    wire.loseAck = (e) => e.kind === KINDS.ROOM_REKEY
    wire.lag = () => true
    await expect(keeper.rekey({ authoritySk, removed: [members[1]!.participant] })).rejects.toThrow('no relay answered')
    await settle()
    // The room has moved; only the keeper does not know.
    expect(members[0]!.epoch).toBe(1)
    expect(keeper.epoch).toBe(0)
    wire.loseAck = () => false
    await keeper.rekey({ authoritySk, removed: [members[1]!.participant] })
    wire.catchUp()
    await settle()
    expect(new Set(sent().map((e) => e.id)).size).toBe(1)
    expect(keys([keeper, members[0]!])).toHaveLength(1)
    expect(keeper.epoch).toBe(1)
    expect(keeper.behind).toBe(false)
    expect(conflicts).toEqual([])
    // And the room goes on from there.
    await keeper.rekey({ authoritySk, scheduled: true })
    await keeper.chat.send('still together')
    await settle()
    expect(members[0]!.chat.messages().map((m) => m.text)).toEqual(['still together'])
  })

  it('follows its own rekey when a relay hands it back late, with no retry', async () => {
    const { authoritySk, keeper, members, wire, conflicts } = await room(1)
    wire.loseAck = (e) => e.kind === KINDS.ROOM_REKEY
    wire.lag = () => true
    await expect(keeper.rekey({ authoritySk })).rejects.toThrow('no relay answered')
    wire.catchUp()
    await settle()
    expect(keeper.epoch).toBe(1)
    expect(keeper.behind).toBe(false)
    expect(keys([keeper, ...members])).toHaveLength(1)
    expect(conflicts).toEqual([])
  })

  it('finishes a turn of the key it may have sent before removing somebody', async () => {
    const { authoritySk, keeper, members, wire, conflicts, sent } = await room(2)
    const gone = members[1]!
    wire.loseAck = (e) => e.kind === KINDS.ROOM_REKEY
    wire.lag = () => true
    await expect(keeper.rekey({ authoritySk, scheduled: true })).rejects.toThrow('no relay answered')
    wire.loseAck = () => false
    const notice = await keeper.rekey({ authoritySk, removed: [gone.participant] })
    wire.catchUp()
    await settle()
    expect(notice).toMatchObject({ epoch: 2, removed: [gone.participant] })
    expect(new Set(sent().map((e) => e.id)).size).toBe(2)
    expect(keys([keeper, members[0]!])).toHaveLength(1)
    expect(keeper.epoch).toBe(2)
    // Removed for certain: the key they were given last is not the room's.
    expect(gone.epoch).toBe(1)
    expect(conflicts).toEqual([])
  })

  it('never carries out a removal or a close that is no longer asked for', async () => {
    const { authoritySk, keeper, members, wire } = await room(2)
    wire.refuse = (e) => e.kind === KINDS.ROOM_REKEY
    await expect(keeper.rekey({ authoritySk, removed: [members[1]!.participant] })).rejects.toThrow('relay refused it')
    wire.refuse = () => false
    expect((await keeper.rekey({ authoritySk, scheduled: true })).removed).toEqual([])
    await settle()
    expect(keeper.epoch).toBe(1)
    expect(keys([keeper, ...members])).toHaveLength(1)

    wire.refuse = (e) => e.kind === KINDS.ROOM_REKEY
    await expect(keeper.rekey({ authoritySk, closed: true })).rejects.toThrow('relay refused it')
    wire.refuse = () => false
    expect((await keeper.rekey({ authoritySk, scheduled: true })).closed).toBe(false)
    await settle()
    expect([keeper, ...members].map((s) => s.closed)).toEqual([false, false, false])
    expect(keys([keeper, ...members])).toHaveLength(1)
  })

  it('does not close a room quietly when asked to destroy it', async () => {
    const { authoritySk, keeper, wire, sent } = await room(1)
    wire.refuse = (e) => e.kind === KINDS.ROOM_REKEY
    await expect(keeper.rekey({ authoritySk, closed: true })).rejects.toThrow('relay refused it')
    wire.refuse = () => false
    expect((await keeper.rekey({ authoritySk, closed: true, destruct: true })).destruct).toBe(true)
    expect(sent()).toHaveLength(1)
    expect(keeper.closed).toBe(true)
  })

  it.each([['never had', false], ['kept', true]])('can still destroy a room after a close the relay %s', async (_, kept) => {
    const { authoritySk, keeper, members, wire, sent } = await room(1)
    wire.lag = () => true
    if (kept) wire.loseAck = isRekey
    else wire.lose = isRekey
    await expect(keeper.rekey({ authoritySk, closed: true })).rejects.toThrow('no relay answered')
    wire.lose = wire.loseAck = () => false
    expect((await keeper.rekey({ authoritySk, closed: true, destruct: true })).destruct).toBe(true)
    wire.catchUp()
    await settle()
    expect(new Set(sent().map((e) => e.id)).size).toBe(kept ? 2 : 1)
    expect([keeper.closed, members[0]!.closed]).toEqual([true, true])
    expect(keeper.unconfirmedRekey).toBeUndefined()
  })

  it('goes on holding a close that may be out when the one to replace it is turned away', async () => {
    const { authoritySk, keeper, members, wire, sent } = await room(1)
    wire.lag = () => true
    wire.loseAck = isRekey
    await expect(keeper.rekey({ authoritySk, closed: true })).rejects.toThrow('no relay answered')
    wire.refuse = isRekey
    await expect(keeper.rekey({ authoritySk, closed: true, destruct: true })).rejects.toThrow('relay refused it')
    expect(keeper.unconfirmedRekey).toEqual({ epoch: 1, removed: [], closed: true })
    await expect(keeper.rekey({ authoritySk, scheduled: true })).rejects.toThrow('an earlier close is not confirmed')
    wire.refuse = wire.loseAck = () => false
    await keeper.rekey({ authoritySk, closed: true })
    expect(new Set(sent().map((e) => e.id)).size).toBe(1)
    expect([keeper.closed, members[0]!.closed]).toEqual([true, true])
  })

  it('ends the room by the close that got out when the one to replace it never did', async () => {
    const { authoritySk, keeper, members, wire, sent } = await room(1)
    wire.lag = () => true
    wire.loseAck = isRekey
    await expect(keeper.rekey({ authoritySk, closed: true })).rejects.toThrow('no relay answered')
    wire.lose = isRekey
    await expect(keeper.rekey({ authoritySk, closed: true, destruct: true })).rejects.toThrow('no relay answered')
    expect(keeper.unconfirmedRekey).toMatchObject({ closed: true, destruct: true })
    wire.catchUp()
    await settle()
    // Everybody is out, nobody was told to destroy it, and it is too late to.
    expect([keeper.closed, members[0]!.closed]).toEqual([true, true])
    expect(keeper.unconfirmedRekey).toBeUndefined()
    wire.lose = wire.loseAck = () => false
    await expect(keeper.rekey({ authoritySk, closed: true, destruct: true })).rejects.toThrow('this room has been closed')
    expect(sent()).toHaveLength(1)
  })

  it('does not take back a close that may already have destroyed the room', async () => {
    const { authoritySk, keeper, wire } = await room(1)
    wire.lag = () => true
    wire.loseAck = isRekey
    await expect(keeper.rekey({ authoritySk, closed: true, destruct: true })).rejects.toThrow('no relay answered')
    await expect(keeper.rekey({ authoritySk, closed: true })).rejects.toThrow('an earlier close is not confirmed')
    expect(keeper.unconfirmedRekey).toMatchObject({ closed: true, destruct: true })
  })

  it('follows a rekey made elsewhere over one it never got out, and drops its own', async () => {
    const { authoritySk, keeper, members, wire, relay, conflicts, sent } = await room(1)
    wire.refuse = (e) => e.kind === KINDS.ROOM_REKEY
    await expect(keeper.rekey({ authoritySk })).rejects.toThrow('relay refused it')
    // The same owner, from another device that never saw the first attempt.
    const next = { epoch: 1, secret: generateEpochSecret() }
    relay.publish(encodeRekeyEvent({
      roomId: keeper.roomId, authoritySk, current: keeper.epochKeys(), next,
      recipients: [keeper.device, members[0]!.device], removed: [], commit: true, now: NOW,
    }))
    await settle()
    expect(keys([keeper, ...members])).toHaveLength(1)
    expect(keeper.epoch).toBe(1)
    wire.refuse = () => false
    await keeper.rekey({ authoritySk })
    await settle()
    expect(keeper.epoch).toBe(2)
    expect(sent()).toHaveLength(2)
    expect(keys([keeper, ...members])).toHaveLength(1)
    expect(conflicts).toEqual([])
  })

  it('refuses anything else for an epoch while a removal may be out, until it is asked for again', async () => {
    const { authoritySk, keeper, members, wire, conflicts, sent } = await room(3)
    const [stays, gone, other] = members as [RoomSession, RoomSession, RoomSession]
    wire.loseAck = (e) => e.kind === KINDS.ROOM_REKEY
    wire.lag = () => true
    await expect(keeper.rekey({ authoritySk, removed: [gone.participant], by: stays.participant })).rejects.toThrow('no relay answered')
    wire.loseAck = () => false
    expect(keeper.unconfirmedRekey).toEqual({ epoch: 1, removed: [gone.participant], by: stays.participant, closed: false })
    for (const different of [{ removed: [other.participant] }, { scheduled: true }, { closed: true }, {}]) {
      await expect(keeper.rekey({ authoritySk, ...different })).rejects.toThrow('an earlier removal is not confirmed')
    }
    expect(sent()).toHaveLength(1)
    // Whoever asks for it this time, it is the one already signed that goes out.
    const notice = await keeper.rekey({ authoritySk, removed: [gone.participant], by: other.participant })
    expect(notice.by).toBe(stays.participant)
    expect(new Set(sent().map((e) => e.id)).size).toBe(1)
    expect(keeper.unconfirmedRekey).toBeUndefined()
    await keeper.rekey({ authoritySk, removed: [other.participant] })
    wire.catchUp()
    await settle()
    expect(keys([keeper, stays])).toHaveLength(1)
    expect(keeper.epoch).toBe(2)
    expect(conflicts).toEqual([])
  })

  it('goes on holding a rekey that may be out when a resend is turned away', async () => {
    const { authoritySk, keeper, members, wire, sent } = await room(2)
    const removed = [members[1]!.participant]
    wire.loseAck = (e) => e.kind === KINDS.ROOM_REKEY
    wire.lag = () => true
    await expect(keeper.rekey({ authoritySk, removed })).rejects.toThrow('no relay answered')
    wire.refuse = (e) => e.kind === KINDS.ROOM_REKEY
    await expect(keeper.rekey({ authoritySk, removed })).rejects.toThrow('relay refused it')
    expect(keeper.unconfirmedRekey?.removed).toEqual(removed)
    wire.refuse = wire.loseAck = () => false
    await keeper.rekey({ authoritySk, removed })
    expect(new Set(sent().map((e) => e.id)).size).toBe(1)
    expect(keys([keeper, members[0]!])).toHaveLength(1)
  })

  it('closes when its own close comes back late', async () => {
    const { authoritySk, keeper, members, wire, sent } = await room(1)
    wire.loseAck = (e) => e.kind === KINDS.ROOM_REKEY
    wire.lag = () => true
    await expect(keeper.rekey({ authoritySk, closed: true })).rejects.toThrow('no relay answered')
    expect(keeper.closed).toBe(false)
    // Not turned into something else while it may already have happened.
    await expect(keeper.rekey({ authoritySk, scheduled: true })).rejects.toThrow('an earlier close is not confirmed')
    wire.catchUp()
    await settle()
    expect([keeper, ...members].map((s) => s.closed)).toEqual([true, true])
    expect(keeper.unconfirmedRekey).toBeUndefined()
    expect(sent()).toHaveLength(1)
  })

  it('sends nothing more once the room is left with the parts still going out', async () => {
    const { authoritySk, keeper, members, wire, sent } = await room(2, { large: true })
    const publish = wire.publish.bind(wire)
    wire.publish = async (event) => {
      await publish(event)
      if (event.kind === KINDS.ROOM_REKEY_SHARD) await keeper.leave()
    }
    await expect(keeper.rekey({ authoritySk })).rejects.toThrow('left the room before its key change was sent')
    expect(sent()).toHaveLength(0)
    expect(keeper.unconfirmedRekey).toBeUndefined()
    await settle()
    expect(members.map((s) => s.epoch)).toEqual([0, 0])
  })

  it('forgets a rekey it was holding when it leaves', async () => {
    const { authoritySk, keeper, wire } = await room(1)
    wire.loseAck = (e) => e.kind === KINDS.ROOM_REKEY
    wire.lag = () => true
    await expect(keeper.rekey({ authoritySk })).rejects.toThrow('no relay answered')
    expect(keeper.unconfirmedRekey).toBeDefined()
    await keeper.leave()
    expect(keeper.unconfirmedRekey).toBeUndefined()
    wire.catchUp()
    expect(keeper.epoch).toBe(0)
  })

  it('refuses a retry signed by anybody but the authority', async () => {
    const { authoritySk, keeper, wire, sent } = await room(1)
    wire.refuse = (e) => e.kind === KINDS.ROOM_REKEY
    await expect(keeper.rekey({ authoritySk })).rejects.toThrow('relay refused it')
    wire.refuse = () => false
    await expect(keeper.rekey({ authoritySk: generateSecretKey() })).rejects.toThrow('only the room authority')
    expect(sent()).toHaveLength(0)
  })

  it.each([
    ['a scheduled one the relay kept', false, true], ['a removal the relay kept', true, true],
    ['a scheduled one it never had', false, false], ['a removal it never had', true, false],
  ])('leaves nobody out who arrived while it was unconfirmed: %s', async (_, removes, kept) => {
    const { authoritySk, keeper, members, wire, conflicts, sent, session, relay } = await room(3, { desks: true })
    const gone = removes ? members.pop()! : undefined
    const change = removes ? { removed: [gone!.participant] } : { scheduled: true }
    wire.lag = isRekey
    if (kept) wire.loseAck = isRekey
    else wire.lose = isRekey
    await expect(keeper.rekey({ authoritySk, ...change })).rejects.toThrow('no relay answered')
    // Sealed before Dave was here, and sent again after.
    // He asks the room for the key, and again if whoever knows him had not moved yet.
    const dave = session('Dave', new SimTransport(relay), { epochRequestTimeoutMs: 1_000 })
    await dave.join([], {})
    await settle()
    wire.loseAck = wire.lose = () => false
    await keeper.rekey({ authoritySk, ...change })
    wire.catchUp()
    await vi.waitFor(() => expect(keys([keeper, ...members, dave])).toHaveLength(1), { timeout: 15_000 })
    expect(new Set(sent().map((e) => e.id)).size).toBe(1)
    expect(keeper.epoch).toBe(1)
    if (gone) expect(gone.epoch).toBe(0)
    expect(conflicts).toEqual([])
  }, 20_000)
})
