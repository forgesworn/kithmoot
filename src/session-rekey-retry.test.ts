import { afterEach, describe, expect, it } from 'vitest'
import { generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { SimRelay, SimTransport } from '../test/sim-relay.js'
import { RoomSession, type EpochConflict, type PrimaryRoomSessionOptions } from './session.js'
import { localIdentity } from './identity.js'
import { encodeRekeyEvent, generateEpochSecret } from './epoch.js'
import { KINDS } from './kinds.js'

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
  /** Hold back what the relay delivers, as a slow relay does. */
  lag = false
  readonly #late: (() => void)[] = []

  override async publish(event: Event): Promise<void> {
    if (this.refuse(event)) throw new Error('relay refused it')
    await super.publish(event)
    if (this.loseAck(event)) throw new Error('no relay answered in time')
  }

  override subscribe(...[filters, onEvent, onEose]: Parameters<SimTransport['subscribe']>): () => void {
    return super.subscribe(filters, (event) => {
      if (this.lag) this.#late.push(() => onEvent(event))
      else onEvent(event)
    }, onEose)
  }

  catchUp(): void {
    this.lag = false
    for (const deliver of this.#late.splice(0)) deliver()
  }
}

/** A keeper and `others` members, all in the room. `large` makes the room's
 *  member list long enough that a rekey no longer fits in one event. */
async function room(others: number, opts: { large?: boolean; commitRekey?: (event: Event) => Promise<void> } = {}) {
  const relay = new SimRelay()
  const authoritySk = generateSecretKey()
  const authority = getPublicKey(authoritySk)
  const conflicts: EpochConflict[] = []
  const wire = new FlakyTransport(relay)
  const session = (name: string, transport: SimTransport, more: Partial<PrimaryRoomSessionOptions> = {}) => {
    const s = new RoomSession({
      transport, secret: SECRET, identity: localIdentity(generateSecretKey()), deviceSk: generateSecretKey(), name,
      now: () => NOW, announceJitterMs: 0, authority, epochSettleMs: 0,
      // Nobody is handed a key they missed: what a rekey did is what shows.
      memberEpochDesk: false, onEpochConflict: (c) => conflicts.push(c), ...more,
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
  return { relay, authoritySk, authority, keeper, members, wire, conflicts, sent }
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
  })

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
  })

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
  })
})
