import { describe, it, expect } from 'vitest'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { requestOwnerApprovedRoomAdmission } from '@forgesworn/fold-kit'
import type { OwnerApprovedRoomAdmission } from '@forgesworn/fold-kit'
import { RoomAgent } from './agent.js'
import type { KeeperState, CreateRoomOptions, KnockNotice, AskFirstNotice } from './agent.js'
import { SimRelay, SimTransport } from '../test/sim-relay.js'
import { CONTROL_CHANNEL, decodeControl, encodeControl } from './control.js'
import type { ControlMessage } from './control.js'
import { KINDS } from './kinds.js'
import { parseRoomLink } from './link.js'
import { localIdentity } from './identity.js'
import type { ParticipantIdentity } from './identity.js'
import { requestPersistentRoomAdmission } from './persistent-invitation.js'
import { RoomSession } from './session.js'
import { parseKeeperState, serialiseKeeperState } from './keeper-state.js'
import { verifyAskFirstState, verifyRoomLink } from './ask-first.js'
import { bytesToHex } from '@noble/hashes/utils'

const BASE = 'https://example.test/j/'
const sim = ['wss://sim']

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0))
}
async function settleUntil(done: () => boolean, rounds = 40): Promise<void> {
  for (let i = 0; i < rounds && !done(); i++) await settle()
}
const transportFor = (relay: SimRelay) => () => new SimTransport(relay)

type Card = Extract<ControlMessage, { op: 'approval-request' }>

/** A keeper room as rooms are today: its link carries the key. Ada is its
 *  admin and Bob a member, both agents that came in on the link. */
async function linkRoom(extra: Partial<CreateRoomOptions> = {}) {
  const relay = new SimRelay({ replay: true })
  const adaId = localIdentity(generateSecretKey())
  const bobId = localIdentity(generateSecretKey())
  const states: KeeperState[] = []
  const knocks: KnockNotice[] = []
  const switches: AskFirstNotice[] = []
  const keeper = await RoomAgent.create({
    base: BASE, name: 'Keeper', relays: sim, transport: transportFor(relay), announceJitterMs: 0,
    admins: [adaId.pubkey], onState: (s) => void states.push(s), ...extra,
  })
  keeper.onKnock((n) => knocks.push(n))
  keeper.onAskFirst((n) => switches.push(n))
  const oldUrl = keeper.url
  const join = (identity: ParticipantIdentity, name: string, link = keeper.url) =>
    RoomAgent.join({ link, name, identity, transport: transportFor(relay), announceJitterMs: 0, ...(extra.now ? { now: extra.now } : {}) })
  const ada = await join(adaId, 'Ada')
  const bob = await join(bobId, 'Bob')
  await settleUntil(() => keeper.roster().length >= 3)
  return { relay, adaId, bobId, states, knocks, switches, keeper, oldUrl, ada, bob, join }
}

/** What anybody who ever held the old link can get from it: the room's root key. */
async function rootFromOldLink(relay: SimRelay, oldUrl: string): Promise<Uint8Array> {
  return (await requestPersistentRoomAdmission({ transport: new SimTransport(relay), invitation: parseRoomLink(oldUrl).invitation! })).secret
}

const ask = (agent: RoomAgent, on: boolean) => agent.session.channel(CONTROL_CHANNEL).send(encodeControl({ op: 'ask-first', on }))

const ops = <T extends ControlMessage['op']>(agent: RoomAgent, op: T) => agent.session.channel(CONTROL_CHANNEL).messages()
  .map((m) => decodeControl(m.text))
  .filter((c): c is Extract<ControlMessage, { op: T }> => c?.op === op)

/** A device holding only the room's root key and nothing the room knows, asking to be brought up to date. */
function stranger(relay: SimRelay, keeper: RoomAgent, secret: Uint8Array, catchUp: true | 'authority') {
  const deviceSk = generateSecretKey()
  const session = new RoomSession({
    transport: new SimTransport(relay), secret,
    identity: localIdentity(generateSecretKey()), deviceSk, name: 'Stranger', announceJitterMs: 0, epochSettleMs: 0,
    authority: keeper.link.invitation!.inviter, memberEpochDesk: false, epochCatchUp: catchUp, epochRequestTimeoutMs: 800,
  })
  return { session, device: getPublicKey(deviceSk) }
}

async function switchedOn(room: Awaited<ReturnType<typeof linkRoom>>) {
  await ask(room.ada, true)
  await settleUntil(() => room.keeper.keeperState?.askFirst === true && room.ada.askFirstState?.on === true, 80)
  expect(room.keeper.keeperState?.askFirst).toBe(true)
}

describe('an admin switches a link keeper room to asking first', () => {
  it('after the switch the keeper’s desk hands an old-link holder who never joined no current key, with nobody removed', async () => {
    const room = await linkRoom()
    const root = await rootFromOldLink(room.relay, room.oldUrl)
    await switchedOn(room)
    expect(room.keeper.session.removed.size).toBe(0)
    const { session } = stranger(room.relay, room.keeper, root, 'authority')
    await expect(session.join([], {})).rejects.toThrow()
    expect(session.epoch).toBeLessThan(room.keeper.session.epoch)
    // Refused without a word to the admins: the old key proves nothing, and
    // anybody holding it could otherwise raise cards at will.
    await settle(); await settle()
    expect(ops(room.ada, 'approval-request')).toEqual([])
    await Promise.all([room.ada.leave(), room.bob.leave(), room.keeper.leave()])
  }, 15_000)

  it('and a member’s desk on this agent stops handing it on: nobody’s member desk answers the stranger', async () => {
    const room = await linkRoom()
    const root = await rootFromOldLink(room.relay, room.oldUrl)
    await switchedOn(room)
    await settleUntil(() => room.bob.announcedLinkBearer !== undefined)
    const { session, device } = stranger(room.relay, room.keeper, root, true)
    await expect(session.join([], {})).rejects.toThrow()
    expect(room.relay.published.some((e) => e.kind === KINDS.MEMBER_EPOCH_REQUEST && e.pubkey === device)).toBe(true)
    expect(room.relay.published.filter((e) => e.kind === KINDS.MEMBER_EPOCH_GRANT)).toEqual([])
    expect(session.epoch).toBeLessThan(room.keeper.session.epoch)
    await Promise.all([room.ada.leave(), room.bob.leave(), room.keeper.leave()])
  }, 15_000)

  it('existing members carry on with no knock: online ones follow the rekey, one away catches up from the keeper', async () => {
    const room = await linkRoom()
    // Carol was in the room, and is away during the switch.
    const carolId = localIdentity(generateSecretKey())
    const carol = await room.join(carolId, 'Carol')
    await settleUntil(() => room.keeper.session.memberList().includes(carolId.pubkey))
    const carolEpoch = carol.session.currentEpoch()
    const root = await rootFromOldLink(room.relay, room.oldUrl)
    await carol.leave()
    const before = room.keeper.session.epoch
    await switchedOn(room)
    // A room never rekeyed moves to epoch 1 first, then on past it.
    const after = room.keeper.session.epoch
    expect(after).toBe(before + 2)
    await settleUntil(() => room.ada.session.epoch === after && room.bob.session.epoch === after)
    expect(room.ada.session.epoch).toBe(after)
    expect(room.bob.session.epoch).toBe(after)
    expect(room.knocks).toEqual([])
    // Back, from what her device kept, on the keeper's desk alone.
    const back = new RoomSession({
      transport: new SimTransport(room.relay), secret: root, identity: carolId, deviceSk: generateSecretKey(), name: 'Carol',
      announceJitterMs: 0, epochSettleMs: 0, authority: room.keeper.link.invitation!.inviter,
      ...(carolEpoch.epoch > 0 ? { epoch: carolEpoch, expectedEpoch: carolEpoch.epoch } : {}),
      memberEpochDesk: false, epochCatchUp: 'authority', epochRequestTimeoutMs: 2_000,
    })
    await back.join([], {})
    await settleUntil(() => back.epoch === after)
    expect(back.epoch).toBe(after)
    await room.ada.chat.send('after the switch')
    await settleUntil(() => back.chat.messages().some((m) => m.text === 'after the switch'))
    expect(back.chat.messages().map((m) => m.text)).toContain('after the switch')
    expect(room.knocks).toEqual([])
    await Promise.all([back.leave(), room.ada.leave(), room.bob.leave(), room.keeper.leave()])
  }, 15_000)

  it('the old link reads as no longer valid, and the new one knocks and carries no key', async () => {
    const room = await linkRoom()
    await switchedOn(room)
    expect(room.keeper.url).not.toBe(room.oldUrl)
    const link = parseRoomLink(room.keeper.url)
    expect(link.invitation?.ownerApprovedRoom).toBe(room.keeper.roomId)
    expect(link.invitation?.persistent).toBeUndefined()
    expect(link.secret).toBeUndefined()
    expect(room.relay.published.filter((e) => e.kind === KINDS.INVITATION_RETIREMENT)).toHaveLength(1)
    await expect(rootFromOldLink(room.relay, room.oldUrl)).rejects.toThrow(/retired/)
    await expect(RoomAgent.join({ link: room.oldUrl, name: 'Late', transport: transportFor(room.relay), announceJitterMs: 0 })).rejects.toThrow(/retired/)
    expect(room.switches).toEqual([{ on: true, by: room.adaId.pubkey, changed: true, converted: true }])
    // Asked again: nothing changes.
    await ask(room.ada, true)
    await settleUntil(() => room.switches.length >= 2)
    expect(room.switches.at(-1)).toEqual({ on: true, by: room.adaId.pubkey, changed: false })
    expect(room.relay.published.filter((e) => e.kind === KINDS.INVITATION_RETIREMENT)).toHaveLength(1)
    await Promise.all([room.ada.leave(), room.bob.leave(), room.keeper.leave()])
  }, 15_000)

  it('a non-admin’s switch is ignored', async () => {
    const room = await linkRoom()
    const epoch = room.keeper.session.epoch
    await ask(room.bob, true)
    await settle(); await settle()
    expect(room.keeper.keeperState?.askFirst).toBeUndefined()
    expect(room.keeper.url).toBe(room.oldUrl)
    expect(room.keeper.session.epoch).toBe(epoch)
    expect(room.switches).toEqual([])
    expect(room.relay.published.filter((e) => e.kind === KINDS.INVITATION_RETIREMENT)).toEqual([])
    // And the keeper says it can, and does not.
    await settleUntil(() => room.bob.askFirstState !== undefined)
    expect(room.bob.askFirstState).toEqual({ on: false, can: true, version: 0 })
    await Promise.all([room.ada.leave(), room.bob.leave(), room.keeper.leave()])
  }, 15_000)

  it('switched off, a knock is let in without asking; on again, it is asked about again', async () => {
    const room = await linkRoom()
    await switchedOn(room)
    await ask(room.ada, false)
    await settleUntil(() => room.keeper.askFirstState?.on === false && room.ada.askFirstState?.on === false)
    expect(room.keeper.keeperState?.asking).toBe(false)
    const knock = (name: string, timeoutMs = 5_000) => requestOwnerApprovedRoomAdmission({
      transport: new SimTransport(room.relay), invitation: parseRoomLink(room.keeper.url).invitation!, name, timeoutMs, retryMs: 100,
    })
    const open: OwnerApprovedRoomAdmission = await knock('Rowan')
    expect(open.epoch.epoch).toBe(room.keeper.session.epoch)
    expect(room.knocks.map((k) => k.outcome)).toEqual(['without asking'])
    expect(ops(room.ada, 'approval-request')).toEqual([])
    // On again: a card.
    await ask(room.ada, true)
    await settleUntil(() => room.keeper.askFirstState?.on === true)
    const asking = knock('Sam')
    let card: Card | undefined
    for (let i = 0; i < 200 && !card; i++) {
      card = ops(room.ada, 'approval-request').find((c) => c.knock?.name === 'Sam')
      if (!card) await new Promise((r) => setTimeout(r, 25))
    }
    expect(card).toBeDefined()
    await room.ada.session.channel(CONTROL_CHANNEL).send(encodeControl({ op: 'approval', id: card!.id, verdict: 'let in' }))
    expect((await asking).epoch.epoch).toBe(room.keeper.session.epoch)
    expect(room.switches.map((n) => [n.on, n.changed])).toEqual([[true, true], [false, true], [true, true]])
    await Promise.all([room.ada.leave(), room.bob.leave(), room.keeper.leave()])
  }, 15_000)

  it('the state op verifies, and the state, the link and the refusal survive a restart', async () => {
    const room = await linkRoom()
    const authority = room.keeper.link.invitation!.inviter
    const root = await rootFromOldLink(room.relay, room.oldUrl)
    await switchedOn(room)
    const states = ops(room.ada, 'ask-first-state')
    const newest = states.sort((a, b) => b.version - a.version)[0]!
    expect(newest.on).toBe(true)
    expect(newest.can).toBe(true)
    expect(newest.version).toBeGreaterThan(0)
    expect(verifyAskFirstState({ roomId: room.keeper.roomId, state: newest, sig: newest.sig, authority })).toBe(true)
    // A member forging "off" at a higher version is not believed.
    expect(verifyAskFirstState({ roomId: room.keeper.roomId, state: { ...newest, on: false, version: newest.version + 1 }, sig: newest.sig, authority })).toBe(false)
    const link = ops(room.ada, 'link').at(-1)!
    expect(link.bearer).toBe(bytesToHex(parseRoomLink(room.keeper.url).invitation!.bearer))
    expect(verifyRoomLink({ roomId: room.keeper.roomId, version: link.version, rotatedAt: link.rotatedAt, bearer: link.bearer, sig: link.sig, authority })).toBe(true)
    // The link carries the room's own rotatedAt, the one its grants carry, and the signature covers it.
    expect(link.rotatedAt).toBe(room.states.at(-1)!.rotatedAt)
    expect(verifyRoomLink({ roomId: room.keeper.roomId, version: link.version, rotatedAt: link.rotatedAt + 1, bearer: link.bearer, sig: link.sig, authority })).toBe(false)

    const saved = room.states.at(-1)!
    const written = JSON.parse(serialiseKeeperState(saved))
    expect(written).toMatchObject({ v: 3, askFirst: true, askingAt: newest.version })
    expect(written).not.toHaveProperty('persistent')
    expect(written).not.toHaveProperty('invitation')
    expect(written.known).toEqual(expect.arrayContaining([room.adaId.pubkey, room.bobId.pubkey]))
    await room.keeper.leave()
    const reopened = await RoomAgent.create({
      base: BASE, name: 'Keeper', relays: sim, transport: transportFor(room.relay), announceJitterMs: 0,
      admins: [room.adaId.pubkey], state: parseKeeperState(serialiseKeeperState(saved)),
    })
    expect(reopened.url).toBe(room.keeper.url)
    expect(reopened.askFirstState).toEqual({ on: true, can: true, version: newest.version })
    // The retirement went out again.
    expect(room.relay.published.filter((e) => e.kind === KINDS.INVITATION_RETIREMENT).length).toBeGreaterThanOrEqual(2)
    // And the desk still refuses the old link's key.
    const { session } = stranger(room.relay, reopened, root, 'authority')
    await expect(session.join([], {})).rejects.toThrow()
    // While a member still in the room is known.
    await room.bob.leave()
    const bobBack = await RoomAgent.join({ link: reopened.url, name: 'Bob', identity: room.bobId, transport: transportFor(room.relay), announceJitterMs: 0 })
    expect(bobBack.session.epoch).toBe(reopened.session.epoch)
    expect(ops(room.ada, 'approval-request')).toEqual([])
    await Promise.all([bobBack.leave(), room.ada.leave(), reopened.leave()])
  }, 20_000)

  it('from a room past epoch 0, a newcomer let in is handed the room’s month since it left epoch 0', async () => {
    const start = Math.floor(Date.now() / 1000)
    let t = start
    const clock = () => t
    const room = await linkRoom({ now: clock })
    t = start + 100
    const carol = localIdentity(generateSecretKey()).pubkey
    await room.keeper.remove(carol)
    await settleUntil(() => room.ada.session.epoch === 1)
    expect(room.keeper.session.epoch).toBe(1)
    t = start + 200
    await switchedOn(room)
    expect(room.keeper.session.epoch).toBe(2)
    const rotatedAt = room.keeper.keeperState!.rotatedAt!
    expect(rotatedAt).toBeLessThanOrEqual(start + 100)
    const knocking = requestOwnerApprovedRoomAdmission({
      transport: new SimTransport(room.relay), invitation: parseRoomLink(room.keeper.url).invitation!, name: 'Dee', timeoutMs: 5_000, retryMs: 100, now: clock,
    })
    let card: Card | undefined
    for (let i = 0; i < 200 && !card; i++) {
      card = ops(room.ada, 'approval-request').find((c) => c.knock?.name === 'Dee')
      if (!card) await new Promise((r) => setTimeout(r, 25))
    }
    await room.ada.session.channel(CONTROL_CHANNEL).send(encodeControl({ op: 'approval', id: card!.id, verdict: 'let in' }))
    const admitted = await knocking
    expect(admitted.epoch).toMatchObject({ epoch: 2, rotatedAt, desk: 'authority' })
    expect(admitted.epoch.passed?.map((e) => e.epoch)).toEqual([1])
    await Promise.all([room.ada.leave(), room.bob.leave(), room.keeper.leave()])
  }, 15_000)

  it('keeps what was said before the switch: a newcomer let in reads it, and so does the keeper after a restart', async () => {
    const room = await linkRoom()
    await room.ada.chat.send('before the switch')
    await settleUntil(() => room.keeper.chat.messages().some((m) => m.text === 'before the switch'))
    await switchedOn(room)
    await ask(room.ada, false)
    await settleUntil(() => room.keeper.askFirstState?.on === false)
    const dee = await RoomAgent.join({ link: room.keeper.url, name: 'Dee', transport: transportFor(room.relay), announceJitterMs: 0 })
    await settleUntil(() => dee.chat.messages().some((m) => m.text === 'before the switch'))
    expect(dee.chat.messages().map((m) => m.text)).toContain('before the switch')
    await room.keeper.leave()
    const reopened = await RoomAgent.create({
      base: BASE, name: 'Keeper', relays: sim, transport: transportFor(room.relay), announceJitterMs: 0,
      admins: [room.adaId.pubkey], state: parseKeeperState(serialiseKeeperState(room.states.at(-1)!)),
    })
    expect(reopened.session.pastSecrets().map((e) => e.epoch)).toContain(0)
    await settleUntil(() => reopened.chat.messages().some((m) => m.text === 'before the switch'))
    expect(reopened.chat.messages().map((m) => m.text)).toContain('before the switch')
    await Promise.all([dee.leave(), room.ada.leave(), room.bob.leave(), reopened.leave()])
  }, 20_000)

  it('switched off, a knock is still asked about once somebody has been removed: it may be them under a new key', async () => {
    const room = await linkRoom()
    await switchedOn(room)
    await ask(room.ada, false)
    await settleUntil(() => room.keeper.askFirstState?.on === false)
    await room.keeper.remove(localIdentity(generateSecretKey()).pubkey)
    const knocking = requestOwnerApprovedRoomAdmission({
      transport: new SimTransport(room.relay), invitation: parseRoomLink(room.keeper.url).invitation!, name: 'Eve', timeoutMs: 5_000, retryMs: 100,
    })
    let card: Card | undefined
    for (let i = 0; i < 200 && !card; i++) {
      card = ops(room.ada, 'approval-request').find((c) => c.knock?.name === 'Eve')
      if (!card) await new Promise((r) => setTimeout(r, 25))
    }
    expect(card).toBeDefined()
    await room.ada.session.channel(CONTROL_CHANNEL).send(encodeControl({ op: 'approval', id: card!.id, verdict: 'let in' }))
    expect((await knocking).epoch.epoch).toBe(room.keeper.session.epoch)
    expect(room.knocks.map((k) => k.outcome)).toEqual(['asked', 'let in'])
    await Promise.all([room.ada.leave(), room.bob.leave(), room.keeper.leave()])
  }, 15_000)

  it('an agent that came in on the old link restarts on the new one and is let in with no card', async () => {
    const room = await linkRoom()
    await switchedOn(room)
    await room.bob.leave()
    await expect(room.join(room.bobId, 'Bob', room.oldUrl)).rejects.toThrow(/retired/)
    const back = await room.join(room.bobId, 'Bob', room.keeper.url)
    expect(back.session.epoch).toBe(room.keeper.session.epoch)
    expect(room.knocks.map((k) => k.outcome)).toEqual(['known'])
    expect(ops(room.ada, 'approval-request')).toEqual([])
    await Promise.all([back.leave(), room.ada.leave(), room.keeper.leave()])
  }, 15_000)

  it('the storage list goes on at a later version than the old invitation carried it', async () => {
    const room = await linkRoom({ groupWithdraw: true })
    await settleUntil(() => ops(room.ada, 'storage').length > 0)
    const before = Math.max(...ops(room.ada, 'storage').map((s) => s.version))
    expect(room.keeper.keeperState?.invitation?.created_at).toBe(before)
    await switchedOn(room)
    await settleUntil(() => Math.max(...ops(room.ada, 'storage').map((s) => s.version)) > before)
    expect(Math.max(...ops(room.ada, 'storage').map((s) => s.version))).toBeGreaterThan(before)
    expect(room.keeper.keeperState?.storageAt).toBeGreaterThan(before)
    expect(room.ada.storageNodes).toEqual([])
    await Promise.all([room.ada.leave(), room.bob.leave(), room.keeper.leave()])
  }, 15_000)

  for (const past of [false, true]) {
    it(`an updated member hears the new link, and shuts its desk, before the rekey moves the room on${past ? ' (a room past epoch 0)' : ''}`, async () => {
      const room = await linkRoom()
      if (past) {
        await room.keeper.remove(localIdentity(generateSecretKey()).pubkey)
        await settleUntil(() => room.bob.session.epoch === 1)
      }
      const before = room.keeper.session.epoch
      // When Bob's session reaches the key the room ends the switch at, his
      // app must already know the room's new link: until it does, his desk
      // would hand that key to anybody holding the old link.
      const reached = new Map<number, boolean>()
      room.bob.onEpoch((notice) => { reached.set(notice.epoch, room.bob.announcedLinkBearer !== undefined) })
      await switchedOn(room)
      await settleUntil(() => room.bob.announcedLinkBearer !== undefined && room.bob.session.epoch === room.keeper.session.epoch)
      // The room did move on past what the old link's holders could hold.
      expect(room.keeper.session.epoch).toBeGreaterThan(before)
      expect(reached.get(room.keeper.session.epoch)).toBe(true)
      await Promise.all([room.ada.leave(), room.bob.leave(), room.keeper.leave()])
    }, 15_000)
  }

  it('a keeper stopped between writing the change and its rekey moves the room on when it starts again', async () => {
    const room = await linkRoom()
    await room.keeper.remove(localIdentity(generateSecretKey()).pubkey)
    await settleUntil(() => room.bob.session.epoch === 1)
    await switchedOn(room)
    // The state as written just before the rekey: changed, still at the old key.
    const written = room.states.find((s) => s.askFirst === true)!
    expect(written.epoch).toBe(1)
    await Promise.all([room.ada.leave(), room.bob.leave(), room.keeper.leave()])
    // A relay that never saw the rekey: as if the keeper had stopped first.
    const relay = new SimRelay({ replay: true })
    const reopened = await RoomAgent.create({
      base: BASE, name: 'Keeper', relays: sim, transport: transportFor(relay), announceJitterMs: 0,
      admins: [room.adaId.pubkey], state: parseKeeperState(serialiseKeeperState(written)),
    })
    await settleUntil(() => reopened.session.epoch > 1, 80)
    expect(reopened.session.epoch).toBeGreaterThan(1)
    await reopened.leave()
  }, 20_000)

  it('cannot be switched on in a conference room, and says why', async () => {
    const room = await linkRoom({ endsAt: Math.floor(Date.now() / 1000) + 3_600 })
    await settleUntil(() => room.ada.askFirstState !== undefined)
    expect(room.ada.askFirstState).toMatchObject({ on: false, can: false })
    await expect(room.keeper.setAskFirst(true, room.adaId.pubkey)).rejects.toThrow(/conference/)
    expect(room.switches.at(-1)).toMatchObject({ on: true, changed: false, refused: expect.stringMatching(/conference/) })
    expect(room.keeper.keeperState?.askFirst).toBeUndefined()
    await Promise.all([room.ada.leave(), room.bob.leave(), room.keeper.leave()])
  }, 15_000)
})
