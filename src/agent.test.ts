import { describe, it, expect, vi } from 'vitest'
import { generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { nip44 } from 'nostr-tools'
import { RoomAgent, AGENT_CHANNEL, TRANSCRIPT_CHANNEL } from './agent.js'
import { REKEY_JITTER_SECONDS } from './rekey-schedule.js'
import type { KeeperState } from './agent.js'
import { SimRelay, SimTransport } from '../test/sim-relay.js'
import { CONTROL_CHANNEL, decodeControl, encodeControl } from './control.js'
import { deriveEpoch, verifyAdmins, verifyChannels } from './epoch.js'
import { readRekeyEvidence } from './member-epoch.js'
import { KINDS } from './kinds.js'
import type { RekeyNotice } from './epoch.js'
import { encodeJoinUrl } from './room.js'
import { encodeRoomLink, parseRoomLink } from './link.js'
import { localIdentity } from './identity.js'
import type { ParticipantIdentity } from './identity.js'
import { InvitationDeclinedError, requestOwnerApprovedRoomAdmission } from '@forgesworn/fold-kit'
import type { OwnerApprovedRoomAdmission } from '@forgesworn/fold-kit'
import { requestRoomAdmissionCapability, roomInvitation } from './invitation.js'
import { requestPersistentRoomAdmission } from './persistent-invitation.js'
import { RoomSession } from './session.js'
import { parseKeeperState, serialiseKeeperState } from './keeper-state.js'
import type { CreateRoomOptions, KnockNotice } from './agent.js'
import type { ControlMessage } from './control.js'

const BASE = 'https://example.test/j/'

/** Lets scheduled re-announces and admission grants run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0))
}

/**
 * Settle until something is true, rather than for a fixed number of ticks.
 *
 * A fixed `settle()` is enough for one hop. An exchange that goes request ->
 * keeper -> signed announcement -> every member is three, and a tick count
 * that covers it on an idle machine does not cover it under a full suite.
 * That is a flaky test rather than a real failure, so the condition is what
 * is waited on.
 */
async function settleUntil(done: () => boolean, rounds = 20): Promise<void> {
  for (let i = 0; i < rounds && !done(); i++) await settle()
}

function transportFor(relay: SimRelay) {
  return () => new SimTransport(relay)
}

describe('RoomAgent', () => {
  it('a keeper makes a room and an agent joins it from the link, as an agent', async () => {
    const relay = new SimRelay({ replay: true })
    const keeper = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0 })
    expect(keeper.hosting).toBe(true)
    expect(keeper.keeperState).toBeDefined()
    expect(parseRoomLink(keeper.url).invitation).toBeDefined()

    const ada = await RoomAgent.join({ link: keeper.url, name: 'Ada', transport: transportFor(relay), announceJitterMs: 0 })
    await settle()

    expect(ada.roomId).toBe(keeper.roomId)
    const seen = keeper.roster().find((v) => v.participant === ada.participant)
    expect(seen?.agent).toBe(true)
    expect(seen?.name).toBe('Ada')
    // New v3 rooms grant durable membership without delegating an inviter key.
    expect(parseRoomLink(keeper.url).invitation?.persistent).toBe(true)
    expect(ada.hosting).toBe(false)

    // Chat both ways, on the room's own conversation.
    await ada.chat.send('hello')
    await keeper.chat.send('welcome')
    // Sorted: both land in the same second, and a tie breaks on a random id.
    expect(keeper.chat.messages().map((m) => m.text).sort()).toEqual(['hello', 'welcome'])

    ada.leave()
    keeper.leave()
  })

  it('a conference room: the keeper keeps the end, a joiner learns it, and both tag what they publish', async () => {
    const relay = new SimRelay({ replay: true })
    let t = Math.floor(Date.now() / 1000)
    const now = () => t
    const ends = t + 86_400
    let saved: KeeperState | undefined
    const keeper = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0, now, endsAt: ends, onState: (s) => { saved = s } })
    expect(keeper.keeperState?.endsAt).toBe(ends)
    const ada = await RoomAgent.join({ link: keeper.url, name: 'Ada', transport: transportFor(relay), announceJitterMs: 0, now })
    expect(ada.session.endsAt).toBe(ends)
    await ada.chat.send('hello')
    await settle()
    const invitation = relay.published.filter((e) => e.kind === 1463)
    expect(invitation.length).toBeGreaterThan(0)
    for (const event of relay.published) expect(event.tags, `kind ${event.kind}`).toContainEqual(['expiration', String(ends)])

    // Once the end has passed, the link refuses (a relay that ignores NIP-40
    // still serves the invitation), and a keeper will not reopen the room.
    t = ends
    await expect(RoomAgent.join({ link: keeper.url, name: 'Late', transport: transportFor(relay), announceJitterMs: 0, now })).rejects.toThrow(/conference room has ended/)
    const reopened = RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(new SimRelay({ replay: true })), announceJitterMs: 0, now, state: keeper.keeperState })
    await expect(reopened).rejects.toThrow(/conference room has ended/)

    // Closing it says so with a tombstone that lapses with the room.
    await keeper.closeRoom()
    const retirement = relay.published.find((e) => e.kind === 1461)
    expect(retirement?.tags).toContainEqual(['expiration', String(ends)])
    expect(saved?.endsAt).toBe(ends)
    ada.leave()
    keeper.leave()
  })

  it('refuses to make a conference room that ends in the past or beyond 30 days', async () => {
    const relay = new SimRelay({ replay: true })
    const t = Math.floor(Date.now() / 1000)
    await expect(RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), now: () => t, endsAt: t })).rejects.toThrow(/past/)
    await expect(RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), now: () => t, endsAt: t + 31 * 86_400 })).rejects.toThrow(/30 days/)
  })

  it('a second agent joins the stored group after the keeper has gone', async () => {
    const relay = new SimRelay({ replay: true })
    const keeper = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0 })
    const ada = await RoomAgent.join({ link: keeper.url, name: 'Ada', transport: transportFor(relay), announceJitterMs: 0 })
    await settle()
    keeper.leave()
    await settle()

    const bob = await RoomAgent.join({ link: keeper.url, name: 'Bob', transport: transportFor(relay), announceJitterMs: 0 })
    await settle()
    expect(bob.roomId).toBe(keeper.roomId)
    expect(ada.roster().map((v) => v.name).sort()).toEqual(['Ada', 'Bob'])
    ada.leave()
    bob.leave()
  })

  it('existing v2 keeper state keeps its link and delegated admission', async () => {
    const relay = new SimRelay({ replay: true })
    const state = { secret: generateSecretKey(), inviterSk: generateSecretKey(), bearer: generateSecretKey() }
    const keeper = await RoomAgent.create({ base: BASE, name: 'Legacy keeper', state, relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0 })
    const ada = await RoomAgent.join({ link: keeper.url, name: 'Ada', transport: transportFor(relay), announceJitterMs: 0 })
    expect(parseRoomLink(keeper.url).invitation?.persistent).toBeUndefined()
    expect(ada.hosting).toBe(true)
    keeper.leave()
    const bob = await RoomAgent.join({ link: keeper.url, name: 'Bob', transport: transportFor(relay), announceJitterMs: 0 })
    expect(bob.roomId).toBe(ada.roomId)
    ada.leave(); bob.leave()
  })

  it('reopens the same room from persisted keeper state' , async () => {
    const relay = new SimRelay({ replay: true })
    const first = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0 })
    const state = first.keeperState!
    const url = first.url
    first.leave()

    const again = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0, state })
    expect(again.roomId).toBe(first.roomId)
    expect(again.url).toBe(url)
    again.leave()
  })

  it('agents talk among themselves on the agents channel and the people can read it', async () => {
    const relay = new SimRelay({ replay: true })
    const keeper = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0, agent: false })
    const ada = await RoomAgent.join({ link: keeper.url, name: 'Ada', transport: transportFor(relay), announceJitterMs: 0 })
    const bob = await RoomAgent.join({ link: keeper.url, name: 'Bob', transport: transportFor(relay), announceJitterMs: 0 })
    await settle()
    // Open before anybody speaks; the simulator replays nothing.
    keeper.backchannel
    bob.backchannel
    await ada.backchannel.send('I will take the research')
    expect(bob.backchannel.messages().map((m) => m.text)).toEqual(['I will take the research'])
    expect(keeper.backchannel.messages().map((m) => m.text)).toEqual(['I will take the research'])
    expect(keeper.chat.messages()).toEqual([])
    expect(keeper.backchannel.channel).toBe(AGENT_CHANNEL)
    expect(keeper.transcripts.channel).toBe(TRANSCRIPT_CHANNEL)
    keeper.leave()
    ada.leave()
    bob.leave()
  })

  it('joins a legacy secret link, without hosting anything', async () => {
    const relay = new SimRelay({ replay: true })
    const secret = new Uint8Array(32).fill(4)
    const url = encodeJoinUrl(BASE, secret, ['wss://sim'])
    const agent = await RoomAgent.join({ link: url, name: 'Ada', transport: transportFor(relay), announceJitterMs: 0 })
    expect(agent.hosting).toBe(false)
    expect(agent.link.secret).toBeDefined()
    agent.leave()
  })

  it('refuses a pairing link, which is for a person’s second device', async () => {
    const relay = new SimRelay({ replay: true })
    const keeper = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0 })
    const pairing = encodeRoomLink(BASE, { ...keeper.link, pairingCode: new Uint8Array(16).fill(1) })
    await expect(RoomAgent.join({ link: pairing, name: 'Ada', transport: transportFor(relay) })).rejects.toThrow(/pairing/)
    keeper.leave()
  })

  it('a keeper opens a channel for an admin, ignores anybody else, and remembers it across a restart', async () => {
    const relay = new SimRelay({ replay: true })
    const adminSk = generateSecretKey()
    const admin = localIdentity(adminSk)
    const states: KeeperState[] = []
    const keeper = await RoomAgent.create({
      base: BASE,
      name: 'Keeper',
      relays: ['wss://sim'],
      transport: transportFor(relay),
      announceJitterMs: 0,
      admins: [admin.pubkey],
      onState: (s) => {
        states.push(s)
      },
    })
    const ada = await RoomAgent.join({ link: keeper.url, name: 'Ada', identity: admin, transport: transportFor(relay), announceJitterMs: 0 })
    const mallory = await RoomAgent.join({ link: keeper.url, name: 'Mallory', transport: transportFor(relay), announceJitterMs: 0 })
    await settle()

    // Found by content rather than by position. The keeper legitimately
    // announces an empty list on the first `catalogue?`, every arriving
    // client sends one, and the simulator stamps messages from a fixed
    // clock - so "the last one" is not a well-defined thing to assert on.
    const announcementOf = (name: string) =>
      keeper
        .channel(CONTROL_CHANNEL)
        .messages()
        .map((m) => decodeControl(m.text))
        .find((c) => c?.op === 'channels' && c.channels.includes(name))

    // Mallory holds the room key like everybody else, and that buys her
    // nothing: structure is not something a chat message may change.
    await mallory.channel(CONTROL_CHANNEL).send(encodeControl({ op: 'channel', name: 'mallory-only', open: true }))
    await settle()
    await settle()
    expect(keeper.announcedChannels.has('mallory-only')).toBe(false)

    await ada.channel(CONTROL_CHANNEL).send(encodeControl({ op: 'channel', name: 'shipping', open: true }))
    await settleUntil(() => ada.announcedChannels.has('shipping') && mallory.announcedChannels.has('shipping'))
    const list = announcementOf('shipping')
    expect(list?.op).toBe('channels')
    if (list?.op !== 'channels') throw new Error('unreachable')
    expect(list.channels).toEqual(['shipping'])
    expect(
      verifyChannels({ roomId: keeper.roomId, epoch: 0, channels: list.channels, sig: list.sig, authority: keeper.link.invitation!.inviter }),
    ).toBe(true)
    // Everybody in the room, agents included, sees the same list.
    expect([...ada.announcedChannels]).toEqual(['shipping'])
    expect([...mallory.announcedChannels]).toEqual(['shipping'])

    // Closing takes it off the list. It does not pretend the messages are
    // gone: everybody admitted still holds the key that opens them.
    await ada.channel(CONTROL_CHANNEL).send(encodeControl({ op: 'channel', name: 'shipping', open: false }))
    await settleUntil(() => !ada.announcedChannels.has('shipping'))
    expect([...ada.announcedChannels]).toEqual([])

    // And the keeper's own memory of it survives a restart, so a bounce
    // does not empty the room's channel list on every screen.
    await ada.channel(CONTROL_CHANNEL).send(encodeControl({ op: 'channel', name: 'design', open: true }))
    await settleUntil(() => states.at(-1)?.channels?.includes('design') === true)
    expect(states.at(-1)?.channels).toEqual(['design'])

    keeper.leave()
    ada.leave()
    mallory.leave()
  })

  it('a keeper opens no channel under a name the room already keeps a stream under, and lets one opened before go', async () => {
    const relay = new SimRelay({ replay: true })
    const admin = localIdentity(generateSecretKey())
    const states: KeeperState[] = []
    const keeper = await RoomAgent.create({
      base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0,
      admins: [admin.pubkey], onState: (s) => { states.push(s) },
    })
    const ada = await RoomAgent.join({ link: keeper.url, name: 'Ada', identity: admin, transport: transportFor(relay), announceJitterMs: 0 })
    await settle()

    // A channel is its name: one called board would be the board's own stream.
    for (const name of ['board', 'boards', 'assignments', 'control']) {
      await ada.channel(CONTROL_CHANNEL).send(encodeControl({ op: 'channel', name, open: true }))
      await expect(keeper.setChannel(name, true)).rejects.toThrow(/used by the room itself/)
    }
    // Asked after them, so it is answered after them.
    await ada.channel(CONTROL_CHANNEL).send(encodeControl({ op: 'channel', name: 'shipping', open: true }))
    await settleUntil(() => ada.announcedChannels.has('shipping'))
    expect([...ada.announcedChannels]).toEqual(['shipping'])
    expect(states.at(-1)?.channels).toEqual(['shipping'])
    const state = keeper.keeperState!
    keeper.leave()
    ada.leave()

    // A room that opened one before the rule: its keeper still starts, still
    // announces it, and can still close it.
    const again = await RoomAgent.create({
      base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0,
      admins: [admin.pubkey], state: { ...state, channels: ['board', 'shipping'] }, onState: (s) => { states.push(s) },
    })
    const back = await RoomAgent.join({ link: again.url, name: 'Ada', identity: admin, transport: transportFor(relay), announceJitterMs: 0 })
    await settleUntil(() => back.announcedChannels.has('board'))
    expect([...back.announcedChannels].sort()).toEqual(['board', 'shipping'])
    await back.channel(CONTROL_CHANNEL).send(encodeControl({ op: 'channel', name: 'board', open: false }))
    await settleUntil(() => !back.announcedChannels.has('board'))
    expect([...back.announcedChannels]).toEqual(['shipping'])
    expect(states.at(-1)?.channels).toEqual(['shipping'])
    again.leave()
    back.leave()
  })

  it('a keeper removes a member on an admin’s signed request, and not on anybody else’s', async () => {
    const relay = new SimRelay({ replay: true })
    const adminSk = generateSecretKey()
    const admin = localIdentity(adminSk)
    const states: KeeperState[] = []
    const keeper = await RoomAgent.create({
      base: BASE,
      name: 'Keeper',
      relays: ['wss://sim'],
      transport: transportFor(relay),
      announceJitterMs: 0,
      admins: [admin.pubkey],
      onState: (s) => {
        states.push(s)
      },
    })
    const ada = await RoomAgent.join({ link: keeper.url, name: 'Ada', identity: admin, transport: transportFor(relay), announceJitterMs: 0 })
    const bob = await RoomAgent.join({ link: keeper.url, name: 'Bob', transport: transportFor(relay), announceJitterMs: 0 })
    const carol = await RoomAgent.join({ link: keeper.url, name: 'Carol', transport: transportFor(relay), announceJitterMs: 0 })
    await settle()
    expect(keeper.roster().map((v) => v.name).sort()).toEqual(['Ada', 'Bob', 'Carol', 'Keeper'])

    // The keeper said who the admins are, signed by the room's authority.
    const announced = keeper.channel(CONTROL_CHANNEL).messages().map((m) => decodeControl(m.text)).find((c) => c?.op === 'admins')
    expect(announced?.op).toBe('admins')
    if (announced?.op !== 'admins') throw new Error('unreachable')
    expect(announced.admins).toEqual([admin.pubkey])
    expect(verifyAdmins({ roomId: keeper.roomId, epoch: 0, admins: announced.admins, sig: announced.sig, authority: keeper.link.invitation!.inviter })).toBe(true)

    // Carol is nobody special: her request goes nowhere.
    await carol.channel(CONTROL_CHANNEL).send(encodeControl({ op: 'remove', participant: bob.participant }))
    await settle()
    expect(keeper.session.epoch).toBe(0)
    expect(keeper.roster().map((v) => v.name).sort()).toEqual(['Ada', 'Bob', 'Carol', 'Keeper'])

    // Ada is an admin: Bob is removed, and everybody who is left knows why.
    const epochs: RekeyNotice[] = []
    carol.onEpoch((n) => epochs.push(n))
    let bobTold: { epoch: number; by?: string } | undefined
    bob.onRemoved((n) => (bobTold = n))
    await ada.channel(CONTROL_CHANNEL).send(encodeControl({ op: 'remove', participant: bob.participant }))
    await settle()
    expect(keeper.session.epoch).toBe(1)
    expect(carol.session.epoch).toBe(1)
    expect(bob.session.epoch).toBe(0)
    expect(epochs).toHaveLength(1)
    expect(epochs[0]!.removed).toEqual([bob.participant])
    expect(epochs[0]!.by).toBe(admin.pubkey)
    expect(bobTold).toEqual({ epoch: 1, by: admin.pubkey })
    expect(keeper.roster().map((v) => v.name).sort()).toEqual(['Ada', 'Carol', 'Keeper'])
    expect(states.at(-1)?.epoch).toBe(1)
    expect(states.at(-1)?.removed).toEqual([bob.participant])
    expect(states.at(-1)?.epochSecret).toHaveLength(32)

    // Chat after the fact: Carol reads it, Bob does not.
    await ada.chat.send('just us now')
    await settle()
    expect(carol.chat.messages().map((m) => m.text)).toEqual(['just us now'])
    expect(bob.chat.messages()).toEqual([])

    // The link is still open, but once the room has removed somebody, a key
    // it has never seen is not handed the room on the link alone: that is
    // exactly what a removed person under a new key looks like (#207).
    // Somebody in the room lets them in, and then they are.
    bob.leave()
    const daveIdentity = localIdentity(generateSecretKey())
    expect(carol.session.knows(daveIdentity.pubkey)).toBe(false)
    carol.session.letIn(daveIdentity.pubkey)
    const dave = await RoomAgent.join({ link: keeper.url, name: 'Dave', identity: daveIdentity, transport: transportFor(relay), announceJitterMs: 0 })
    expect(dave.session.epoch).toBe(1)
    dave.leave()
    keeper.leave()
    ada.leave()
    carol.leave()
  })

  it('a removed participant presenting the link again is refused the epoch', async () => {
    const relay = new SimRelay({ replay: true })
    const bobIdentity = localIdentity(generateSecretKey())
    const keeper = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0 })
    const bob = await RoomAgent.join({ link: keeper.url, name: 'Bob', identity: bobIdentity, transport: transportFor(relay), announceJitterMs: 0 })
    await settle()
    await keeper.remove(bob.participant)
    await settle()
    await bob.leave()
    await expect(
      RoomAgent.join({ link: keeper.url, name: 'Bob', identity: bobIdentity, transport: transportFor(relay), announceJitterMs: 0 }),
    ).rejects.toThrow(/removed/)
    // Removing twice is one epoch, not two.
    await keeper.remove(bob.participant)
    expect(keeper.session.epoch).toBe(1)
    keeper.leave()
  })

  it('the keeper hands a newcomer the epochs the room has left as well as the current one', async () => {
    const relay = new SimRelay({ replay: true })
    const keeper = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0 })
    const ada = await RoomAgent.join({ link: keeper.url, name: 'Ada', transport: transportFor(relay), announceJitterMs: 0 })
    const bob = await RoomAgent.join({ link: keeper.url, name: 'Bob', transport: transportFor(relay), announceJitterMs: 0 })
    const carol = await RoomAgent.join({ link: keeper.url, name: 'Carol', transport: transportFor(relay), announceJitterMs: 0 })
    await settle()
    await keeper.remove(bob.participant)
    await settle()
    await ada.chat.send('in epoch 1')
    await keeper.remove(carol.participant)
    await settle()
    bob.leave()
    carol.leave()
    expect(keeper.session.epoch).toBe(2)

    // Dave holds no copy of either rekey, so he asks the keeper: its grant
    // carries epoch 1 too, and he reads what was said there.
    const daveIdentity = localIdentity(generateSecretKey())
    keeper.session.letIn(daveIdentity.pubkey)
    const dave = await RoomAgent.join({ link: keeper.url, name: 'Dave', identity: daveIdentity, transport: transportFor(relay), announceJitterMs: 0 })
    await settle()
    expect(dave.session.epoch).toBe(2)
    const epochOne = (agent: RoomAgent) => agent.session.pastSecrets().find((e) => e.epoch === 1)
    expect(epochOne(dave)?.secret).toEqual(epochOne(keeper)?.secret)
    expect(epochOne(dave)?.leftAt).toBe(epochOne(keeper)?.leftAt)
    expect(dave.chat.messages().map((m) => m.text)).toContain('in epoch 1')
    dave.leave()
    ada.leave()
    keeper.leave()
  }, 15_000) // Dave's ask waits out the desk's 0.5 to 2 s reply delay

  it('reopens a rekeyed room in the same epoch, still refusing the removed', async () => {
    const relay = new SimRelay({ replay: true })
    const bobIdentity = localIdentity(generateSecretKey())
    let state: KeeperState | undefined
    const first = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0, onState: (s) => void (state = s) })
    const bob = await RoomAgent.join({ link: first.url, name: 'Bob', identity: bobIdentity, transport: transportFor(relay), announceJitterMs: 0 })
    await settle()
    await first.remove(bob.participant)
    await settle()
    await bob.leave()
    await first.leave()
    expect(state?.epoch).toBe(1)

    const again = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0, state })
    expect(again.roomId).toBe(first.roomId)
    expect(again.url).toBe(first.url)
    expect(again.session.epoch).toBe(1)
    expect(again.session.removed.has(bobIdentity.pubkey)).toBe(true)
    await expect(
      RoomAgent.join({ link: again.url, name: 'Bob', identity: bobIdentity, transport: transportFor(relay), announceJitterMs: 0 }),
    ).rejects.toThrow(/removed/)
    // A newcomer after the removal is let in by somebody in the room; here,
    // the keeper itself, as an admin's request would have it (#207).
    const eveIdentity = localIdentity(generateSecretKey())
    again.session.letIn(eveIdentity.pubkey)
    const eve = await RoomAgent.join({ link: again.url, name: 'Eve', identity: eveIdentity, transport: transportFor(relay), announceJitterMs: 0 })
    expect(eve.session.epoch).toBe(1)
    eve.leave()
    again.leave()
  })

  it('a Remove sent while the keeper is down is acted on when it starts again, for a day', async () => {
    const relay = new SimRelay({ replay: true })
    const admin = localIdentity(generateSecretKey())
    const bobIdentity = localIdentity(generateSecretKey())
    const first = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0, admins: [admin.pubkey] })
    const state = first.keeperState
    // Ada's clock is an hour behind, so her Remove reads as an hour old:
    // well past the ten seconds a live request is given.
    const anHourAgo = () => Math.floor(Date.now() / 1000) - 60 * 60
    const ada = await RoomAgent.join({ link: first.url, name: 'Ada', identity: admin, transport: transportFor(relay), announceJitterMs: 0, now: anHourAgo })
    const bob = await RoomAgent.join({ link: first.url, name: 'Bob', identity: bobIdentity, transport: transportFor(relay), announceJitterMs: 0 })
    await settle()
    await first.leave()

    // The keeper is down - a deploy, a reboot - when Ada presses Remove.
    await ada.channel(CONTROL_CHANNEL).send(encodeControl({ op: 'remove', participant: bob.participant }))
    await settle()
    expect(ada.session.epoch).toBe(0)

    // More than a day later, the request has lapsed: a keeper back now leaves Bob be.
    const late = Math.floor(Date.now() / 1000) + 25 * 60 * 60
    const lapsed = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0, admins: [admin.pubkey], now: () => late, state })
    await settle()
    expect(lapsed.session.epoch).toBe(0)
    await lapsed.leave()

    // Back within the day, it acts on it, and in Ada's name.
    let bobTold: { epoch: number; by?: string } | undefined
    bob.onRemoved((n) => (bobTold = n))
    let after: KeeperState | undefined
    const again = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0, admins: [admin.pubkey], state, onState: (s) => void (after = s) })
    await settleUntil(() => again.session.epoch === 1)
    expect(again.session.epoch).toBe(1)
    expect(again.session.removed.has(bobIdentity.pubkey)).toBe(true)
    await settleUntil(() => bobTold !== undefined)
    expect(bobTold).toEqual({ epoch: 1, by: admin.pubkey })

    // And a second restart does not turn the key again for the same request.
    await again.leave()
    expect(after?.removed).toEqual([bobIdentity.pubkey])
    const third = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0, admins: [admin.pubkey], state: after })
    await settle()
    await settle()
    expect(third.session.epoch).toBe(1)
    third.leave()
    bob.leave()
    ada.leave()
  }, 30_000)

  it('after a removal, the keeper asks its admins about a newcomer, and only an admin\u2019s yes lets them in (#207)', async () => {
    const relay = new SimRelay({ replay: true })
    const admin = localIdentity(generateSecretKey())
    const keeper = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0, admins: [admin.pubkey] })
    const ada = await RoomAgent.join({ link: keeper.url, name: 'Ada', identity: admin, transport: transportFor(relay), announceJitterMs: 0 })
    const bob = await RoomAgent.join({ link: keeper.url, name: 'Bob', transport: transportFor(relay), announceJitterMs: 0 })
    const carol = await RoomAgent.join({ link: keeper.url, name: 'Carol', transport: transportFor(relay), announceJitterMs: 0 })
    await settle()
    await keeper.remove(bob.participant)
    await settle()
    bob.leave()

    const dave = localIdentity(generateSecretKey())
    const joining = RoomAgent.join({ link: keeper.url, name: 'Dave', identity: dave, transport: transportFor(relay), announceJitterMs: 0 })
    // The question reaches the room's control channel.
    const asked = async () => {
      for (let i = 0; i < 200; i++) {
        const request = ada.channel(CONTROL_CHANNEL).messages().map((m) => decodeControl(m.text)).find((c) => c?.op === 'approval-request')
        if (request?.op === 'approval-request') return request
        await new Promise((r) => setTimeout(r, 25))
      }
      throw new Error('the keeper never asked')
    }
    const request = await asked()
    expect(request.text).toContain(dave.pubkey.slice(0, 8))
    expect(request.options).toEqual(['let in', 'decline'])
    // Carol is not an admin: her yes counts for nothing.
    await carol.channel(CONTROL_CHANNEL).send(encodeControl({ op: 'approval', id: request.id, verdict: 'let in' }))
    await settle()
    expect(keeper.session.knows(dave.pubkey)).toBe(false)
    // Ada is: Dave is let in, and handed the room on his next ask.
    await ada.channel(CONTROL_CHANNEL).send(encodeControl({ op: 'approval', id: request.id, verdict: 'let in' }))
    const joined = await joining
    expect(keeper.session.knows(dave.pubkey)).toBe(true)
    expect(joined.session.epoch).toBe(1)

    // And an admin's no keeps the next one out.
    const eve = localIdentity(generateSecretKey())
    const eveJoining = RoomAgent.join({ link: keeper.url, name: 'Eve', identity: eve, transport: transportFor(relay), announceJitterMs: 0 }).catch(() => undefined)
    let eveAsked: string | undefined
    for (let i = 0; i < 200 && !eveAsked; i++) {
      const found = ada.channel(CONTROL_CHANNEL).messages().map((m) => decodeControl(m.text)).find((c) => c?.op === 'approval-request' && c.text.includes(eve.pubkey.slice(0, 8)))
      if (found?.op === 'approval-request') eveAsked = found.id
      else await new Promise((r) => setTimeout(r, 25))
    }
    expect(eveAsked).toBeDefined()
    await ada.channel(CONTROL_CHANNEL).send(encodeControl({ op: 'approval', id: eveAsked!, verdict: 'decline' }))
    await new Promise((r) => setTimeout(r, 300))
    expect(keeper.session.knows(eve.pubkey)).toBe(false)
    void eveJoining.then((agent) => agent?.leave())
    joined.leave()
    carol.leave()
    ada.leave()
    keeper.leave()
  }, 30_000)

  it('a restarted keeper still knows the members it saw before, and writes them into its next rekey (#207)', async () => {
    const relay = new SimRelay({ replay: true })
    let state: KeeperState | undefined
    const first = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0, onState: (s) => void (state = s) })
    const ann = await RoomAgent.join({ link: first.url, name: 'Ann', transport: transportFor(relay), announceJitterMs: 0 })
    const bob = await RoomAgent.join({ link: first.url, name: 'Bob', transport: transportFor(relay), announceJitterMs: 0 })
    await settle()
    // Ann has been and gone before the restart; only the state remembers her.
    await ann.leave()
    await first.leave()
    expect(state?.members).toContain(ann.participant)

    const again = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0, state })
    await settle()
    expect(again.session.knows(ann.participant)).toBe(true)
    await again.remove(bob.participant)
    await settle()
    const rekey = relay.published.filter((e) => e.kind === KINDS.ROOM_REKEY).at(-1)!
    const evidence = readRekeyEvidence(rekey, { roomId: again.roomId, authority: again.link.invitation!.inviter, previous: deriveEpoch({ epoch: 0, secret: state!.secret }) })
    expect(evidence?.members).toContain(ann.participant)
    expect(evidence?.members).not.toContain(bob.participant)
    bob.leave()
    again.leave()
  })

  it('an admin closes the room: nobody is kept, the link stops answering, the keeper leaves', async () => {
    const relay = new SimRelay({ replay: true })
    const admin = localIdentity(generateSecretKey())
    let state: KeeperState | undefined
    const keeper = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0, admins: [admin.pubkey], onState: (s) => void (state = s) })
    const ada = await RoomAgent.join({ link: keeper.url, name: 'Ada', identity: admin, transport: transportFor(relay), announceJitterMs: 0 })
    const bob = await RoomAgent.join({ link: keeper.url, name: 'Bob', transport: transportFor(relay), announceJitterMs: 0 })
    await settle()
    let closed: { epoch: number; by?: string } | undefined
    bob.onClosed((n) => (closed = n))
    await ada.channel(CONTROL_CHANNEL).send(encodeControl({ op: 'close' }))
    await settle()
    expect(closed).toEqual({ epoch: 1, by: admin.pubkey })
    expect(state?.closed).toBe(true)
    expect(keeper.hosting).toBe(false)
    await expect(RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), state })).rejects.toThrow(/closed/)
    ada.leave()
    bob.leave()
  })

  it('keeps the identity it is given', async () => {
    const relay = new SimRelay({ replay: true })
    const sk = generateSecretKey()
    const identity = localIdentity(sk)
    const keeper = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0, identity })
    expect(keeper.participant).toBe(identity.pubkey)
    keeper.leave()
  })
})

describe('a removal no relay confirmed', () => {
  /** What the keeper's connections share: whether the relay's answer to a
   *  rekey is lost, and its copies of rekeys that are still to come. */
  class Line {
    losing = false
    /** The relay never had them, rather than kept them and lost the answer. */
    lost = false
    readonly late: (() => void)[] = []
    catchUp(): void {
      this.losing = false
      for (const deliver of this.late.splice(0)) deliver()
    }
  }
  /** Loses and holds back rekeys only. Everything else goes through. */
  class LossyTransport extends SimTransport {
    constructor(relay: SimRelay, readonly line: Line) { super(relay) }
    override async publish(event: Event): Promise<void> {
      const losing = this.line.losing && event.kind === KINDS.ROOM_REKEY
      if (!losing || !this.line.lost) await super.publish(event)
      if (losing) throw new Error('no relay answered in time')
    }
    override subscribe(...[filters, onEvent, onEose]: Parameters<SimTransport['subscribe']>): () => void {
      return super.subscribe(filters, (event) => {
        if (this.line.losing && event.kind === KINDS.ROOM_REKEY) this.line.late.push(() => onEvent(event))
        else onEvent(event)
      }, onEose)
    }
  }

  async function unconfirmed(onState?: (state: KeeperState) => void, lost = false) {
    const relay = new SimRelay({ replay: true })
    const wire = new Line()
    const keeper = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: () => new LossyTransport(relay, wire), announceJitterMs: 0, onState })
    const join = (name: string) => RoomAgent.join({ link: keeper.url, name, transport: transportFor(relay), announceJitterMs: 0 })
    const [ada, bob, carol] = [await join('Ada'), await join('Bob'), await join('Carol')]
    await settleUntil(() => keeper.roster().length === 4)
    wire.losing = true
    wire.lost = lost
    await expect(keeper.remove(bob.participant, ada.participant)).rejects.toThrow('no relay answered')
    expect(keeper.session.epoch).toBe(0)
    const rekeys = () => new Set(relay.published.filter((e) => e.kind === KINDS.ROOM_REKEY).map((e) => e.id)).size
    const leave = async () => { for (const a of [ada, bob, carol, keeper]) await a.leave() }
    return { wire, keeper, ada, bob, carol, join, rekeys, leave }
  }

  it('is finished before the next removal, as it was asked for', async () => {
    const { wire, keeper, ada, bob, carol, rekeys, leave } = await unconfirmed()
    const seen: RekeyNotice[] = []
    keeper.onEpoch((notice) => seen.push(notice))
    // The relay answers again. Its copy of the first rekey is still to come.
    const removal = keeper.remove(carol.participant)
    wire.catchUp()
    await removal
    await settleUntil(() => ada.session.epoch === 2)
    expect(rekeys()).toBe(2)
    expect(seen.map(({ epoch, removed, by }) => ({ epoch, removed, by }))).toEqual([
      { epoch: 1, removed: [bob.participant], by: ada.participant }, { epoch: 2, removed: [carol.participant], by: undefined },
    ])
    expect([...keeper.session.removed].sort()).toEqual([bob.participant, carol.participant].sort())
    expect([keeper.session.epoch, ada.session.epoch]).toEqual([2, 2])
    expect(ada.session.epochKeys().key).toEqual(keeper.session.epochKeys().key)
    await leave()
  })

  it('is not in the way of closing the room', async () => {
    const { wire, keeper, ada, rekeys, leave } = await unconfirmed()
    wire.losing = false
    await keeper.closeRoom()
    await settleUntil(() => ada.session.closed)
    expect(ada.session.closed).toBe(true)
    expect(rekeys()).toBe(2)
    await leave()
  })

  it.each([['kept', false], ['never had', true]])('leaves out nobody who joined while the relay %s it', async (_, lost) => {
    const { wire, keeper, ada, bob, carol, join, rekeys, leave } = await unconfirmed(undefined, lost)
    // In the room, and sealed to nobody by the removal already signed.
    const dave = await join('Dave')
    await settleUntil(() => keeper.roster().some((e) => e.participant === dave.participant))
    wire.losing = false
    const removal = keeper.remove(bob.participant)
    wire.catchUp()
    await removal
    // Dave asks for the key, and again a few seconds later if the keeper had
    // not moved the first time.
    await vi.waitFor(() => expect([ada, carol, dave].map((a) => a.session.epoch)).toEqual([1, 1, 1]), { timeout: 15_000 })
    for (const agent of [ada, carol, dave]) expect(agent.session.epochKeys().key).toEqual(keeper.session.epochKeys().key)
    expect(bob.session.epoch).toBe(0)
    expect(rekeys()).toBe(1)
    await dave.leave()
    await leave()
  }, 20_000)

  it('is finished when the admin asks again, and not signed twice when they ask twice at once', async () => {
    const relay = new SimRelay({ replay: true })
    const wire = new Line()
    let sending: Promise<void> | undefined
    class SlowTransport extends LossyTransport {
      override async publish(event: Event): Promise<void> {
        if (event.kind === KINDS.ROOM_REKEY) await sending
        return super.publish(event)
      }
    }
    const admin = localIdentity(generateSecretKey())
    const keeper = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: () => new SlowTransport(relay, wire), announceJitterMs: 0, admins: [admin.pubkey] })
    const join = (name: string, identity?: ParticipantIdentity) => RoomAgent.join({ link: keeper.url, name, identity, transport: transportFor(relay), announceJitterMs: 0 })
    const [ada, bob, carol] = [await join('Ada', admin), await join('Bob'), await join('Carol')]
    await settleUntil(() => keeper.roster().length === 4)
    const rekeys = () => new Set(relay.published.filter((e) => e.kind === KINDS.ROOM_REKEY).map((e) => e.id)).size
    const ask = (participant: string) => ada.channel(CONTROL_CHANNEL).send(encodeControl({ op: 'remove', participant }))

    // The keeper cannot get it out, and has no way to say so.
    wire.losing = wire.lost = true
    await ask(bob.participant)
    await settleUntil(() => keeper.session.unconfirmedRekey !== undefined)
    expect(keeper.session.unconfirmedRekey?.removed).toEqual([bob.participant])
    await settle()
    expect(ada.session.removed.has(bob.participant)).toBe(false)
    expect(ada.session.epoch).toBe(0)

    // Asked again once a relay answers.
    wire.losing = wire.lost = false
    await ask(bob.participant)
    await settleUntil(() => ada.session.epoch === 1)
    expect(ada.session.removed.has(bob.participant)).toBe(true)
    expect(rekeys()).toBe(1)

    // Asked twice while the first is still on its way.
    let send = () => {}
    sending = new Promise((resolve) => { send = resolve })
    await ask(carol.participant)
    await ask(carol.participant)
    await settle()
    expect(rekeys()).toBe(1)
    send()
    await settleUntil(() => ada.session.epoch === 2)
    await settle()
    expect([keeper.session.epoch, ada.session.epoch, rekeys()]).toEqual([2, 2, 2])
    expect(ada.session.epochKeys().key).toEqual(keeper.session.epochKeys().key)
    for (const agent of [ada, bob, carol, keeper]) await agent.leave()
  }, 20_000)

  it('is kept across a restart once a relay hands it back, though nobody asks again', async () => {
    const states: KeeperState[] = []
    const { wire, keeper, ada, bob, rekeys, leave } = await unconfirmed((state) => { states.push(state) })
    wire.catchUp()
    await settleUntil(() => states.at(-1)?.epoch === 1)
    expect(states.at(-1)).toMatchObject({ epoch: 1, removed: [bob.participant] })
    expect(ada.session.epochKeys().key).toEqual(keeper.session.epochKeys().key)
    // Asked for again, it is already done.
    await keeper.remove(bob.participant)
    expect(rekeys()).toBe(1)
    await leave()
  })
})

describe('private conversations', () => {
  it('an invitation sealed to the agent reaches onInvite, and the agent can open it', async () => {
    const { localPeerCrypt, openInvite, sealInvite, dmPolicy } = await import('./dm.js')
    const relay = new SimRelay({ replay: true })
    const keeper = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0 })
    const agentSk = generateSecretKey()
    const agent = await RoomAgent.join({ link: keeper.url, name: 'Tally', identity: localIdentity(agentSk), transport: transportFor(relay), announceJitterMs: 0 })
    const adaSk = generateSecretKey()
    const ada = await RoomAgent.join({ link: keeper.url, name: 'Ada', identity: localIdentity(adaSk), agent: false, transport: transportFor(relay), announceJitterMs: 0 })
    await settle()

    const received: Parameters<Parameters<RoomAgent['onInvite']>[0]>[0][] = []
    const off = agent.onInvite((invitation) => received.push(invitation))

    // Ada starts a room of two and seals its link to the agent, the way the
    // web client's "Message privately" does.
    const dmLink = encodeRoomLink(BASE, { ...parseRoomLink(keeper.url), policy: dmPolicy(ada.participant, agent.participant) })
    const invite = await sealInvite(dmLink, { to: agent.participant, room: 'ab'.repeat(32), crypt: localPeerCrypt(adaSk) })
    await ada.chat.send('Started a private conversation', { invite })
    await settleUntil(() => received.length > 0)

    expect(received).toHaveLength(1)
    expect(received[0]!.from).toBe(ada.participant)
    expect(received[0]!.name).toBe('Ada')
    expect(received[0]!.room).toBe('ab'.repeat(32))
    const opened = await openInvite(received[0]!.invite, { self: agent.participant, sender: ada.participant, crypt: localPeerCrypt(agentSk) })
    expect(opened).toBe(dmLink)

    // Not for the keeper: the invitation names its addressee.
    const keeperGot: unknown[] = []
    keeper.onInvite((invitation) => keeperGot.push(invitation))
    await settle()
    expect(keeperGot).toHaveLength(0)

    off()
    ada.leave(); agent.leave(); keeper.leave()
  })
})

describe('scheduled rekeys (phase 2a)', () => {
  const DAY = 86_400
  const WEEK = 7 * DAY
  /** Past any epoch's due time: the period and the whole jitter range. */
  const OVERDUE = WEEK + REKEY_JITTER_SECONDS

  /** The devices a rekey carries a copy for, read with the key of the
   *  epoch it leaves. */
  function sealedTo(rekey: { content: string }, roomSecret: Uint8Array): string[] {
    const body = JSON.parse(nip44.v2.decrypt(rekey.content, deriveEpoch({ epoch: 0, secret: roomSecret }).key)) as { keys: Record<string, string> }
    return Object.keys(body.keys).sort()
  }

  function rekeysIn(relay: SimRelay) {
    return relay.published.filter((e) => e.kind === KINDS.ROOM_REKEY)
  }

  it('the keeper rekeys exactly once when due, quietly, removing nobody', async () => {
    const relay = new SimRelay({ replay: true })
    let t = Math.floor(Date.now() / 1000)
    const now = () => t
    let state: KeeperState | undefined
    const keeper = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0, now, rekeyEverySeconds: WEEK, onState: (s) => void (state = s) })
    const ada = await RoomAgent.join({ link: keeper.url, name: 'Ada', transport: transportFor(relay), announceJitterMs: 0, now })
    await settle()
    expect(keeper.rekeyEverySeconds).toBe(WEEK)
    // Epoch 0 has no time of its own: the first check starts the clock.
    expect(await keeper.rekeyIfDue()).toBeUndefined()
    expect(state?.epochAt).toBe(t)
    t += 1
    await ada.chat.send('hello')
    await settleUntil(() => keeper.chat.messages().length > 0)
    t += WEEK - 10
    expect(await keeper.rekeyIfDue()).toBeUndefined()

    const heard: RekeyNotice[] = []
    ada.onEpoch((n) => heard.push(n))
    t += OVERDUE
    const notice = await keeper.rekeyIfDue()
    expect(notice).toMatchObject({ epoch: 1, removed: [], closed: false, scheduled: true })
    await settleUntil(() => ada.session.epoch === 1)
    expect(ada.session.epoch).toBe(1)
    // What the web's notice line keys on: scheduled, nobody removed.
    expect(heard).toHaveLength(1)
    expect(heard[0]).toMatchObject({ epoch: 1, removed: [], closed: false, scheduled: true })
    const evidence = readRekeyEvidence(rekeysIn(relay)[0]!, { roomId: keeper.roomId, authority: keeper.link.invitation!.inviter, previous: deriveEpoch({ epoch: 0, secret: state!.secret }) })
    expect(evidence).toMatchObject({ epoch: 1, removed: [], closed: false, scheduled: true })
    expect(evidence?.members).toContain(ada.participant)

    // Once: the new epoch starts the clock again, and missed weeks are not
    // made up.
    expect(await keeper.rekeyIfDue()).toBeUndefined()
    t += 10 * WEEK
    expect(await keeper.rekeyIfDue()).toBeUndefined()
    expect(rekeysIn(relay)).toHaveLength(1)
    expect(state?.epoch).toBe(1)
    expect(state?.epochAt).toBe(notice!.at)
    expect(state?.past?.map((e) => e.epoch)).toEqual([0])
    ada.leave()
    keeper.leave()
  })

  it('does not rekey when nobody but the keeper has spoken', async () => {
    const relay = new SimRelay({ replay: true })
    let t = Math.floor(Date.now() / 1000)
    const now = () => t
    const keeper = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0, now, rekeyEverySeconds: WEEK })
    const ada = await RoomAgent.join({ link: keeper.url, name: 'Ada', transport: transportFor(relay), announceJitterMs: 0, now })
    await settle()
    await keeper.rekeyIfDue()
    t += 1
    await keeper.chat.send('anybody here?')
    await settle()
    t += 3 * OVERDUE
    expect(await keeper.rekeyIfDue()).toBeUndefined()
    expect(keeper.session.epoch).toBe(0)
    expect(rekeysIn(relay)).toHaveLength(0)
    ada.leave()
    keeper.leave()
  })

  it('does not rekey with the cadence off, which is the default', async () => {
    const relay = new SimRelay({ replay: true })
    let t = Math.floor(Date.now() / 1000)
    const now = () => t
    const keeper = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0, now })
    const ada = await RoomAgent.join({ link: keeper.url, name: 'Ada', transport: transportFor(relay), announceJitterMs: 0, now })
    await settle()
    expect(keeper.rekeyEverySeconds).toBe(0)
    expect(await keeper.rekeyIfDue()).toBeUndefined()
    t += 1
    await ada.chat.send('hello')
    await settle()
    t += 3 * OVERDUE
    expect(await keeper.rekeyIfDue()).toBeUndefined()
    expect(keeper.session.epoch).toBe(0)
    expect(rekeysIn(relay)).toHaveLength(0)
    expect(keeper.keeperState?.epochAt).toBeUndefined()
    // A joiner is no keeper, whatever it is asked.
    expect(await ada.rekeyIfDue()).toBeUndefined()
    ada.leave()
    keeper.leave()
  })

  it('seals to a device seen within the window though it is offline, and not to one seen before it', async () => {
    const relay = new SimRelay({ replay: true })
    const t0 = Math.floor(Date.now() / 1000)
    let t = t0
    const now = () => t
    let state: KeeperState | undefined
    const keeper = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0, now, rekeyEverySeconds: WEEK, onState: (s) => void (state = s) })
    await keeper.rekeyIfDue()
    const bobSk = generateSecretKey()
    const bob = await RoomAgent.join({ link: keeper.url, name: 'Bob', deviceSk: bobSk, transport: transportFor(relay), announceJitterMs: 0, now })
    await settle()
    await bob.leave()
    await settle()

    t = t0 + 25 * DAY
    const adaSk = generateSecretKey()
    const ada = await RoomAgent.join({ link: keeper.url, name: 'Ada', deviceSk: adaSk, transport: transportFor(relay), announceJitterMs: 0, now })
    await settle()
    await ada.chat.send('still here')
    await settleUntil(() => keeper.chat.messages().length > 0)
    await ada.leave()
    await settle()

    t = t0 + 31 * DAY
    const carolSk = generateSecretKey()
    const carol = await RoomAgent.join({ link: keeper.url, name: 'Carol', deviceSk: carolSk, transport: transportFor(relay), announceJitterMs: 0, now })
    await settle()
    expect(keeper.roster().map((v) => v.name)).not.toContain('Ada')

    const notice = await keeper.rekeyIfDue()
    expect(notice?.scheduled).toBe(true)
    const devices = sealedTo(rekeysIn(relay)[0]!, state!.secret)
    // Carol is here; Ada was here six days ago; Bob was last seen 31 days
    // ago, outside the window; the keeper holds the secret already.
    expect(devices).toEqual([getPublicKey(adaSk), getPublicKey(carolSk)].sort())
    expect(devices).not.toContain(getPublicKey(bobSk))
    expect(devices).not.toContain(keeper.device)
    // And the keeper wrote down who it saw, for a restart.
    expect(state?.devices?.map((d) => d.device).sort()).toEqual([getPublicKey(adaSk), getPublicKey(carolSk)].sort())
    carol.leave()
    keeper.leave()
  })

  it('never seals to a removed participant’s device, however recently it was seen', async () => {
    const relay = new SimRelay({ replay: true })
    let t = Math.floor(Date.now() / 1000)
    const now = () => t
    let state: KeeperState | undefined
    const keeper = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0, now, rekeyEverySeconds: WEEK, onState: (s) => void (state = s) })
    const adaSk = generateSecretKey()
    const bobSk = generateSecretKey()
    const ada = await RoomAgent.join({ link: keeper.url, name: 'Ada', deviceSk: adaSk, transport: transportFor(relay), announceJitterMs: 0, now })
    const bob = await RoomAgent.join({ link: keeper.url, name: 'Bob', deviceSk: bobSk, transport: transportFor(relay), announceJitterMs: 0, now })
    await settle()
    await keeper.remove(bob.participant)
    await settle()
    await bob.leave()
    await keeper.rekeyIfDue()
    t += 1
    await ada.chat.send('hello')
    await settleUntil(() => keeper.chat.messages().length > 0)
    await ada.leave()
    await settle()
    t += OVERDUE
    expect((await keeper.rekeyIfDue())?.scheduled).toBe(true)
    const scheduled = rekeysIn(relay).at(-1)!
    const body = JSON.parse(nip44.v2.decrypt(scheduled.content, deriveEpoch(state!.past!.find((e) => e.epoch === 1)!).key)) as { keys: Record<string, string> }
    expect(Object.keys(body.keys)).toEqual([getPublicKey(adaSk)])
    expect(state?.devices?.map((d) => d.device)).toEqual([getPublicKey(adaSk)])
    keeper.leave()
  })

  it('a restarted keeper keeps its clock, seals to the devices it saw before, and rekeys once if overdue', async () => {
    const relay = new SimRelay({ replay: true })
    const t0 = Math.floor(Date.now() / 1000)
    let t = t0
    const now = () => t
    let state: KeeperState | undefined
    const first = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0, now, rekeyEverySeconds: WEEK, onState: (s) => void (state = s) })
    await first.rekeyIfDue()
    const adaSk = generateSecretKey()
    const ada = await RoomAgent.join({ link: first.url, name: 'Ada', deviceSk: adaSk, transport: transportFor(relay), announceJitterMs: 0, now })
    await settle()
    t += 1
    await ada.chat.send('hello')
    await settleUntil(() => first.chat.messages().length > 0)
    await ada.leave()
    await settle()
    await first.rekeyIfDue()
    await first.leave()
    expect(state?.epochAt).toBe(t0)
    expect(state?.devices?.map((d) => d.device)).toEqual([getPublicKey(adaSk)])

    // Three weeks away: one rekey when it is back, not three.
    t = t0 + 3 * WEEK
    const again = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0, now, rekeyEverySeconds: WEEK, state, onState: (s) => void (state = s) })
    await settleUntil(() => again.chat.messages().length > 0)
    expect((await again.rekeyIfDue())?.scheduled).toBe(true)
    expect(await again.rekeyIfDue()).toBeUndefined()
    expect(rekeysIn(relay)).toHaveLength(1)
    expect(sealedTo(rekeysIn(relay)[0]!, state!.secret)).toEqual([getPublicKey(adaSk)])
    again.leave()
  })

  it('a newcomer’s grant carries the epochs the cadence has left', async () => {
    const relay = new SimRelay({ replay: true })
    let t = Math.floor(Date.now() / 1000)
    const now = () => t
    const keeper = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: transportFor(relay), announceJitterMs: 0, now, rekeyEverySeconds: WEEK })
    const ada = await RoomAgent.join({ link: keeper.url, name: 'Ada', transport: transportFor(relay), announceJitterMs: 0, now })
    await settle()
    await keeper.rekeyIfDue()
    t += 1
    await ada.chat.send('in epoch 0')
    await settle()
    t += OVERDUE
    await keeper.rekeyIfDue()
    await settleUntil(() => ada.session.epoch === 1)
    // A week on, Ada's credential has lapsed on this clock (a real device
    // renews it while open), so somebody who has just arrived speaks.
    t += 1
    const bea = await RoomAgent.join({ link: keeper.url, name: 'Bea', transport: transportFor(relay), announceJitterMs: 0, now })
    await settle()
    expect(bea.session.epoch).toBe(1)
    await bea.chat.send('in epoch 1')
    await settleUntil(() => keeper.chat.messages().length > 1)
    t += OVERDUE
    await keeper.rekeyIfDue()
    await settleUntil(() => bea.session.epoch === 2)
    expect(keeper.session.epoch).toBe(2)

    // Dave holds no copy of either rekey, so the keeper's desk brings him
    // in, with the epoch the room left last week.
    const dave = await RoomAgent.join({ link: keeper.url, name: 'Dave', transport: transportFor(relay), announceJitterMs: 0, now })
    await settleUntil(() => dave.chat.messages().some((m) => m.text === 'in epoch 1'))
    expect(dave.session.epoch).toBe(2)
    const epochOne = (agent: RoomAgent) => agent.session.pastSecrets().find((e) => e.epoch === 1)
    expect(epochOne(dave)?.secret).toEqual(epochOne(keeper)?.secret)
    expect(epochOne(dave)?.leftAt).toBe(epochOne(keeper)?.leftAt)
    expect(dave.chat.messages().map((m) => m.text)).toContain('in epoch 1')
    dave.leave()
    bea.leave()
    ada.leave()
    keeper.leave()
  })
})

describe('a keeper that asks first', () => {
  const sim = ['wss://sim']
  const nowSeconds = () => Math.floor(Date.now() / 1000)

  async function askFirstRoom(extra: Partial<CreateRoomOptions> = {}) {
    const relay = new SimRelay({ replay: true })
    const admin = localIdentity(generateSecretKey())
    const states: KeeperState[] = []
    const knocks: KnockNotice[] = []
    const keeper = await RoomAgent.create({
      base: BASE, name: 'Keeper', relays: sim, transport: transportFor(relay), announceJitterMs: 0,
      askFirst: true, admins: [admin.pubkey], onState: (s) => void states.push(s), ...extra,
    })
    keeper.onKnock((n) => knocks.push(n))
    return { relay, admin, states, knocks, keeper }
  }

  /** A device in the room from what a grant hands over, or, with none, from
   *  the keeper's own state: the admin, here, let in long ago. */
  async function inRoom(relay: SimRelay, keeper: RoomAgent, identity: ParticipantIdentity, name: string, admission?: OwnerApprovedRoomAdmission, now?: () => number) {
    const epoch = admission ? { epoch: admission.epoch.epoch, secret: admission.epoch.secret } : keeper.session.currentEpoch()
    const session = new RoomSession({
      transport: new SimTransport(relay),
      secret: admission?.secret ?? keeper.keeperState!.secret,
      identity, deviceSk: generateSecretKey(), name, announceJitterMs: 0, epochSettleMs: 0,
      authority: keeper.link.invitation!.inviter,
      epoch, expectedEpoch: epoch.epoch,
      pastEpochs: admission ? admission.epoch.passed ?? [] : keeper.session.pastSecrets(),
      memberEpochDesk: false, epochCatchUp: 'authority',
      ...(now ? { now } : {}),
    })
    await session.join([], {})
    return session
  }

  /** Open the link: a knock, answered or not. */
  function knock(relay: SimRelay, keeper: RoomAgent, opts: { name?: string; identity?: ParticipantIdentity; participant?: string; timeoutMs?: number; now?: () => number } = {}) {
    return requestOwnerApprovedRoomAdmission({
      transport: new SimTransport(relay),
      invitation: parseRoomLink(keeper.url).invitation!,
      timeoutMs: opts.timeoutMs ?? 5_000,
      retryMs: 100,
      ...(opts.name !== undefined ? { name: opts.name } : {}),
      ...(opts.identity ? { identity: opts.identity, participant: opts.identity.pubkey } : {}),
      ...(opts.participant ? { participant: opts.participant } : {}),
      ...(opts.now ? { now: opts.now } : {}),
    })
  }

  type Card = Extract<ControlMessage, { op: 'approval-request' }>
  const cards = (session: RoomSession): Card[] => session.channel(CONTROL_CHANNEL).messages()
    .map((m) => decodeControl(m.text))
    .filter((c): c is Card => c?.op === 'approval-request' && c.id.startsWith('knock-'))

  /** The card about `name`, once it arrives. By name, not position: two
   *  cards in one second sort by their random ids. */
  async function card(session: RoomSession, name?: string): Promise<Card> {
    for (let i = 0; i < 200; i++) {
      const found = cards(session).find((c) => name === undefined || c.knock?.name === name)
      if (found) return found
      await new Promise((r) => setTimeout(r, 25))
    }
    throw new Error('the keeper never asked')
  }

  const answer = (session: RoomSession, id: string, verdict: string) =>
    session.channel(CONTROL_CHANNEL).send(encodeControl({ op: 'approval', id, verdict }))

  it('makes a version 8 link, publishes no stored invitation and no rekey, and writes state version 3 at epoch 1 first', async () => {
    const { relay, keeper, states } = await askFirstRoom()
    const link = parseRoomLink(keeper.url)
    expect(link.invitation?.ownerApprovedRoom).toBe(keeper.roomId)
    expect(link.invitation?.persistent).toBeUndefined()
    expect(link.secret).toBeUndefined()
    expect(relay.published.filter((e) => e.kind === KINDS.GROUP_INVITATION)).toEqual([])
    expect(relay.published.filter((e) => e.kind === KINDS.ROOM_REKEY)).toEqual([])
    expect(keeper.session.epoch).toBe(1)
    expect(keeper.session.pastSecrets()).toEqual([])
    // On disk before the door opened, as version 3.
    expect(states.length).toBeGreaterThan(0)
    const stored = JSON.parse(serialiseKeeperState(states[0]!))
    expect(stored).toMatchObject({ v: 3, askFirst: true, epoch: 1 })
    expect(stored.rotatedAt).toBe(keeper.keeperState!.rotatedAt)
    expect(stored).not.toHaveProperty('persistent')
    expect(keeper.keeperState!.epochSecret).not.toEqual(keeper.keeperState!.secret)
    keeper.leave()
  })

  it('a guest knocks, the admins get a card, a non-admin’s answer is ignored, and an admin’s "let in" admits them to read the room', async () => {
    const { relay, admin, knocks, keeper } = await askFirstRoom()
    const ignored: string[] = []
    keeper.onApprovalIgnored((i) => ignored.push(i.reason))
    const ada = await inRoom(relay, keeper, admin, 'Ada')
    const bob = await inRoom(relay, keeper, localIdentity(generateSecretKey()), 'Bob')
    const before = nowSeconds()
    let admitted: OwnerApprovedRoomAdmission | undefined
    const knocking = knock(relay, keeper, { name: 'Rowan' }).then((a) => (admitted = a))
    const asked = await card(ada)
    const after = nowSeconds()
    expect(asked.id).toMatch(/^knock-[0-9a-f]{16}$/)
    expect(asked.text).toBe('Rowan wants to join')
    expect(asked.options).toEqual(['let in', 'not now'])
    expect(asked.knock).toEqual({ name: 'Rowan', verified: false })
    expect(asked.expiresAt).toBeGreaterThanOrEqual(before + 85)
    expect(asked.expiresAt).toBeLessThanOrEqual(after + 90)

    // Bob is no admin: his "let in" counts for nothing.
    await answer(bob, asked.id, 'let in')
    await settle()
    expect(admitted).toBeUndefined()
    expect(ignored).toContain('not an approver')

    await answer(ada, asked.id, 'let in')
    await knocking
    expect(admitted!.epoch).toMatchObject({ epoch: 1, desk: 'authority', rotatedAt: keeper.keeperState!.rotatedAt })
    expect(admitted!.epoch.secret).toEqual(keeper.session.currentEpoch().secret)
    expect(admitted!.epoch.passed).toBeUndefined()
    const rowan = await inRoom(relay, keeper, localIdentity(generateSecretKey()), 'Rowan', admitted)
    await ada.chat.send('welcome')
    await settleUntil(() => rowan.chat.messages().length > 0)
    expect(rowan.chat.messages().map((m) => m.text)).toEqual(['welcome'])
    expect(knocks.map((k) => [k.from, k.outcome])).toEqual([['guest', 'asked'], ['guest', 'let in']])
    expect(knocks[0]!.admins).toBe(1)
    await Promise.all([rowan.leave(), ada.leave(), bob.leave(), keeper.leave()])
  })

  it('"not now" tells the person they were declined', async () => {
    const { relay, admin, knocks, keeper } = await askFirstRoom()
    const ada = await inRoom(relay, keeper, admin, 'Ada')
    const knocking = knock(relay, keeper, { name: 'Rowan' })
    const asked = await card(ada)
    await answer(ada, asked.id, 'not now')
    await expect(knocking).rejects.toBeInstanceOf(InvitationDeclinedError)
    expect(knocks.map((k) => k.outcome)).toEqual(['asked', 'not now'])
    await Promise.all([ada.leave(), keeper.leave()])
  })

  it('no answer in time means no grant, and a knock too old to ask about is never put to anybody', async () => {
    const start = nowSeconds()
    let t = start
    const clock = () => t
    const { relay, admin, knocks, keeper } = await askFirstRoom({ now: clock })
    const ada = await inRoom(relay, keeper, admin, 'Ada', undefined, clock)
    const knocking = knock(relay, keeper, { name: 'Rowan', now: clock, timeoutMs: 1_500 })
    const asked = await card(ada)
    // The card's time runs out; an admin's answer after it is too late.
    t = start + 86
    await answer(ada, asked.id, 'let in')
    await expect(knocking).rejects.toThrow(/not answering/)
    expect(relay.published.filter((e) => e.kind === KINDS.INVITATION_GRANT)).toEqual([])

    // A request already 80 seconds old has 5 left on its card: not asked.
    const late = knock(relay, keeper, { name: 'Sam', now: () => t - 80, timeoutMs: 600 })
    await expect(late).rejects.toThrow(/not answering/)
    expect(cards(ada)).toHaveLength(1)
    expect(knocks.map((k) => k.outcome)).toContain('too late')
    expect(relay.published.filter((e) => e.kind === KINDS.INVITATION_GRANT)).toEqual([])
    await Promise.all([ada.leave(), keeper.leave()])
  })

  it('an admin\u2019s "let in" after the card ran out sends no grant, but lets that account in with no card when it knocks again', async () => {
    const start = nowSeconds()
    let t = start
    const clock = () => t
    const { relay, admin, knocks, keeper } = await askFirstRoom({ now: clock })
    const ada = await inRoom(relay, keeper, admin, 'Ada', undefined, clock)
    const carol = localIdentity(generateSecretKey())
    const first = knock(relay, keeper, { name: 'Carol', identity: carol, now: clock, timeoutMs: 1_500 })
    const asked = await card(ada, 'Carol')
    t = start + 86
    await answer(ada, asked.id, 'let in')
    await expect(first).rejects.toThrow(/not answering/)
    expect(relay.published.filter((e) => e.kind === KINDS.INVITATION_GRANT)).toEqual([])
    // Knocking again within ten minutes: straight in.
    const again = await knock(relay, keeper, { identity: carol, now: clock })
    expect(again.epoch.epoch).toBe(1)
    expect(cards(ada)).toHaveLength(1)
    expect(knocks.map((k) => k.outcome)).toEqual(['asked', 'known'])
    // A guest is not remembered that way: nothing proves who knocks again.
    const guest = knock(relay, keeper, { name: 'Gail', now: clock, timeoutMs: 1_500 })
    const guestCard = await card(ada, 'Gail')
    t = start + 86 + 86
    await answer(ada, guestCard.id, 'let in')
    await expect(guest).rejects.toThrow(/not answering/)
    expect(relay.published.filter((e) => e.kind === KINDS.INVITATION_GRANT)).toHaveLength(1)
    await Promise.all([ada.leave(), keeper.leave()])
  })

  it('a second knock from the same account waits on the one card, and at most eight cards are open at once', async () => {
    const { relay, admin, knocks, keeper } = await askFirstRoom()
    const ada = await inRoom(relay, keeper, admin, 'Ada')
    const carol = localIdentity(generateSecretKey())
    const one = knock(relay, keeper, { name: 'Carol', identity: carol })
    await card(ada, 'Carol')
    const two = knock(relay, keeper, { name: 'Carol', identity: carol })
    await settle()
    await answer(ada, (await card(ada, 'Carol')).id, 'let in')
    expect((await one).epoch.epoch).toBe(1)
    expect((await two).epoch.epoch).toBe(1)
    expect(cards(ada)).toHaveLength(1)

    // Eight guests waiting: the ninth is not asked about.
    const waiting = Array.from({ length: 8 }, (_, i) => knock(relay, keeper, { name: `Guest ${i}`, timeoutMs: 3_000 }).catch(() => undefined))
    for (let i = 0; i < 8; i++) await card(ada, `Guest ${i}`)
    await expect(knock(relay, keeper, { name: 'Ninth', timeoutMs: 600 })).rejects.toThrow(/not answering/)
    expect(cards(ada).some((c) => c.knock?.name === 'Ninth')).toBe(false)
    expect(knocks.filter((k) => k.outcome === 'busy')).toHaveLength(1)
    await Promise.all([ada.leave(), keeper.leave()])
    await Promise.all(waiting)
  }, 15_000)

  it('a removed participant gets no card and no grant; an admin, and a member the room knows, come in with no card', async () => {
    const { relay, admin, knocks, keeper } = await askFirstRoom()
    const ada = await inRoom(relay, keeper, admin, 'Ada')
    // Carol, signed in, is let in by Ada and joins.
    const carol = localIdentity(generateSecretKey())
    const carolKnock = knock(relay, keeper, { name: 'Carol', identity: carol })
    const asked = await card(ada)
    expect(asked.knock).toEqual({ name: 'Carol', participant: carol.pubkey, verified: true })
    await answer(ada, asked.id, 'let in')
    const carolIn = await inRoom(relay, keeper, carol, 'Carol', await carolKnock)
    await settle()
    expect(keeper.session.knows(carol.pubkey)).toBe(true)

    // Back from a new device: known, so straight in.
    const again = await knock(relay, keeper, { identity: carol })
    expect(again.epoch.epoch).toBe(1)
    // The admin's own new device: straight in.
    const adminAgain = await knock(relay, keeper, { identity: admin })
    expect(adminAgain.epoch.epoch).toBe(1)
    expect(cards(ada)).toHaveLength(1)

    // Removed: no card, no grant, proven or merely claimed.
    await carolIn.leave()
    await keeper.remove(carol.pubkey)
    await settle()
    expect(keeper.session.epoch).toBe(2)
    const grants = relay.published.filter((e) => e.kind === KINDS.INVITATION_GRANT).length
    await expect(knock(relay, keeper, { identity: carol, timeoutMs: 600 })).rejects.toThrow(/not answering/)
    await expect(knock(relay, keeper, { participant: carol.pubkey, timeoutMs: 600 })).rejects.toThrow(/not answering/)
    expect(relay.published.filter((e) => e.kind === KINDS.INVITATION_GRANT)).toHaveLength(grants)
    expect(cards(ada)).toHaveLength(1)
    expect(knocks.filter((k) => k.outcome === 'removed')).toHaveLength(2)
    expect(knocks.filter((k) => k.outcome === 'known').map((k) => k.from)).toEqual(['account', 'account'])
    await Promise.all([ada.leave(), keeper.leave()])
  }, 15_000)

  it('after a restart: the same link, the same rotatedAt, the members kept, and admission still works', async () => {
    const first = await askFirstRoom()
    const { relay, admin, keeper } = first
    const ada = await inRoom(relay, keeper, admin, 'Ada')
    const dave = localIdentity(generateSecretKey())
    const daveKnock = knock(relay, keeper, { name: 'Dave', identity: dave })
    await answer(ada, (await card(ada)).id, 'let in')
    await (await inRoom(relay, keeper, dave, 'Dave', await daveKnock)).leave()
    await settle()
    const rotatedAt = keeper.keeperState!.rotatedAt
    await keeper.leave()
    const saved = first.states.at(-1)!
    expect(saved.members).toContain(dave.pubkey)

    // From disk, and without the flag: the state says it asks first.
    const states: KeeperState[] = []
    const reopened = await RoomAgent.create({
      base: BASE, name: 'Keeper', relays: sim, transport: transportFor(relay), announceJitterMs: 0,
      admins: [admin.pubkey], state: parseKeeperState(serialiseKeeperState(saved)), onState: (s) => void states.push(s),
    })
    expect(reopened.url).toBe(keeper.url)
    expect(reopened.keeperState!.askFirst).toBe(true)
    expect(reopened.keeperState!.rotatedAt).toBe(rotatedAt)
    expect(reopened.session.epoch).toBe(1)
    expect(reopened.session.knows(dave.pubkey)).toBe(true)
    // Dave is known: straight in, no card.
    const back = await knock(relay, reopened, { identity: dave })
    expect(back.epoch.epoch).toBe(1)
    expect(cards(ada)).toHaveLength(1)
    // A rekey writes version 3 again, rotatedAt unmoved.
    await reopened.remove(localIdentity(generateSecretKey()).pubkey)
    await settle()
    const written = JSON.parse(serialiseKeeperState(states.at(-1)!))
    expect(written).toMatchObject({ v: 3, askFirst: true, epoch: 2, rotatedAt })
    // And a newcomer is still asked about, and handed epoch 1 as passed.
    const ada2 = await inRoom(relay, reopened, admin, 'Ada')
    const erin = knock(relay, reopened, { name: 'Erin' })
    const erinCard = await card(ada2, 'Erin')
    await answer(ada2, erinCard.id, 'let in')
    const erinIn = await erin
    expect(erinIn.epoch.epoch).toBe(2)
    expect(erinIn.epoch.passed?.map((e) => e.epoch)).toEqual([1])
    await Promise.all([ada.leave(), ada2.leave(), reopened.leave()])
  }, 20_000)

  it('refuses to ask first with no admins, for a room that already lets in anyone with its link, or with an end time', async () => {
    const relay = new SimRelay({ replay: true })
    const admin = localIdentity(generateSecretKey()).pubkey
    await expect(RoomAgent.create({ base: BASE, name: 'Keeper', relays: sim, transport: transportFor(relay), askFirst: true })).rejects.toThrow(/at least one --admin/)
    const open = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: sim, transport: transportFor(relay), announceJitterMs: 0 })
    const state = open.keeperState
    await open.leave()
    await expect(RoomAgent.create({ base: BASE, name: 'Keeper', relays: sim, transport: transportFor(relay), askFirst: true, admins: [admin], state })).rejects.toThrow(/lets in anyone with its link/)
    await expect(RoomAgent.create({ base: BASE, name: 'Keeper', relays: sim, transport: transportFor(relay), askFirst: true, admins: [admin], endsAt: nowSeconds() + 3_600 })).rejects.toThrow(/conference/)
    // A stored ask-first state with no admins is refused too: nobody could let anybody in.
    const { keeper } = await askFirstRoom()
    const asking = keeper.keeperState
    await keeper.leave()
    await expect(RoomAgent.create({ base: BASE, name: 'Keeper', relays: sim, transport: transportFor(relay), state: asking })).rejects.toThrow(/at least one --admin/)
  })

  it('never answers an open (version 2 or 3) request for the same bearer', async () => {
    const { relay, keeper } = await askFirstRoom()
    const asking = parseRoomLink(keeper.url).invitation!
    const open = roomInvitation(asking.bearer, asking.inviter)
    await expect(requestRoomAdmissionCapability({ transport: new SimTransport(relay), invitation: open, timeoutMs: 600, retryMs: 100 })).rejects.toThrow(/not answering/)
    await expect(requestPersistentRoomAdmission({ transport: new SimTransport(relay), invitation: { ...open, persistent: true }, timeoutMs: 300 })).rejects.toThrow()
    expect(relay.published.filter((e) => e.kind === KINDS.INVITATION_GRANT)).toEqual([])
    keeper.leave()
  })

  it('a grant epoch that will not build does not stop the door: the current epoch, else the last good one', async () => {
    const { relay, admin, keeper } = await askFirstRoom()
    const ada = await inRoom(relay, keeper, admin, 'Ada')
    const session = keeper.session as unknown as Record<string, unknown>
    // The room's history cannot be read: the current epoch alone still admits.
    session.pastSecrets = () => { throw new Error('history unreadable') }
    const one = knock(relay, keeper, { name: 'Rowan' })
    await answer(ada, (await card(ada, 'Rowan')).id, 'let in')
    expect((await one).epoch.epoch).toBe(1)
    // Nor the epoch itself: the last good one goes out, and its holder
    // catches up at the desk.
    session.currentEpoch = () => { throw new Error('epoch unreadable') }
    const two = knock(relay, keeper, { name: 'Sam' })
    await answer(ada, (await card(ada, 'Sam')).id, 'let in')
    expect((await two).epoch.epoch).toBe(1)
    expect(keeper.hosting).toBe(true)
    delete session.pastSecrets
    delete session.currentEpoch
    // And the door still opens for the next.
    const three = knock(relay, keeper, { name: 'Tess' })
    await answer(ada, (await card(ada, 'Tess')).id, 'let in')
    expect((await three).epoch.epoch).toBe(1)
    await Promise.all([ada.leave(), keeper.leave()])
  })

  it('reposts the signed storage list after an epoch change, and on a catalogue request at most once a minute', async () => {
    const start = nowSeconds()
    let t = start
    const clock = () => t
    const { relay, admin, keeper } = await askFirstRoom({ now: clock, groupWithdraw: true })
    expect(keeper.storageNodes).toEqual([])
    const ada = await inRoom(relay, keeper, admin, 'Ada', undefined, clock)
    const posted = () => ada.channel(CONTROL_CHANNEL).messages().map((m) => decodeControl(m.text)).filter((c) => c?.op === 'storage').length
    await settleUntil(() => posted() >= 1)
    expect(posted()).toBe(1)
    await keeper.remove(localIdentity(generateSecretKey()).pubkey)
    await settleUntil(() => posted() >= 2)
    expect(ada.epoch).toBe(2)
    expect(posted()).toBe(2)
    // Asked again within the minute: not reposted.
    await ada.channel(CONTROL_CHANNEL).send(encodeControl({ op: 'catalogue?' }))
    await settle()
    expect(posted()).toBe(2)
    t = start + 61
    await ada.channel(CONTROL_CHANNEL).send(encodeControl({ op: 'catalogue?' }))
    await settleUntil(() => posted() >= 3)
    expect(posted()).toBe(3)
    await Promise.all([ada.leave(), keeper.leave()])
  })

  it('closing the room retires its link: a knock is told the room has ended', async () => {
    const { relay, keeper } = await askFirstRoom()
    await keeper.closeRoom()
    expect(relay.published.filter((e) => e.kind === KINDS.INVITATION_RETIREMENT)).toHaveLength(1)
    await expect(knock(relay, keeper, { name: 'Late' })).rejects.toThrow(/retired|ended/)
  })

  describe('an agent joining from the link', () => {
    it('knocks, is let in, reads the room, and after a restart is let in again with no card', async () => {
      const { relay, admin, knocks, keeper } = await askFirstRoom()
      const ada = await inRoom(relay, keeper, admin, 'Ada')
      const tally = localIdentity(generateSecretKey())
      const joining = RoomAgent.join({ link: keeper.url, name: 'Tally', identity: tally, transport: transportFor(relay), announceJitterMs: 0 })
      const asked = await card(ada, 'Tally')
      expect(asked.knock).toEqual({ name: 'Tally', participant: tally.pubkey, verified: true })
      await answer(ada, asked.id, 'let in')
      const agent = await joining
      expect(agent.roomId).toBe(keeper.roomId)
      expect(agent.session.epoch).toBe(1)
      // An owner-approved link has no delegation: the agent answers nobody.
      expect(agent.hosting).toBe(false)
      await ada.chat.send('hello Tally')
      await settleUntil(() => agent.chat.messages().length > 0)
      expect(agent.chat.messages().map((m) => m.text)).toEqual(['hello Tally'])
      await settleUntil(() => keeper.roster().some((v) => v.participant === tally.pubkey))
      expect(keeper.roster().find((v) => v.participant === tally.pubkey)?.agent).toBe(true)
      await agent.leave()

      // Restarted: the same account, proven, is somebody the room knows.
      const again = await RoomAgent.join({ link: keeper.url, name: 'Tally', identity: tally, transport: transportFor(relay), announceJitterMs: 0 })
      expect(again.session.epoch).toBe(1)
      expect(cards(ada)).toHaveLength(1)
      expect(knocks.map((k) => [k.from, k.outcome])).toEqual([['account', 'asked'], ['account', 'let in'], ['account', 'known']])
      await Promise.all([again.leave(), ada.leave(), keeper.leave()])
    })

    it('a room-scoped identity knocks under the identity it will use in the room', async () => {
      const { relay, admin, keeper } = await askFirstRoom()
      const ada = await inRoom(relay, keeper, admin, 'Ada')
      const scoped = localIdentity(generateSecretKey())
      const rooms: string[] = []
      const joining = RoomAgent.join({ link: keeper.url, name: 'Tally', identityForRoom: (room) => { rooms.push(room); return scoped }, transport: transportFor(relay), announceJitterMs: 0 })
      const asked = await card(ada, 'Tally')
      expect(asked.knock?.participant).toBe(scoped.pubkey)
      await answer(ada, asked.id, 'let in')
      const agent = await joining
      expect(agent.participant).toBe(scoped.pubkey)
      expect(rooms).toEqual([keeper.roomId])
      await Promise.all([agent.leave(), ada.leave(), keeper.leave()])
    })

    it('"not now" stops the agent joining, and saying so', async () => {
      const { relay, admin, keeper } = await askFirstRoom()
      const ada = await inRoom(relay, keeper, admin, 'Ada')
      const joining = RoomAgent.join({ link: keeper.url, name: 'Tally', transport: transportFor(relay), announceJitterMs: 0 })
      await answer(ada, (await card(ada, 'Tally')).id, 'not now')
      await expect(joining).rejects.toBeInstanceOf(InvitationDeclinedError)
      await Promise.all([ada.leave(), keeper.leave()])
    })

    it('an agent away through a removal catches up from the keeper alone', async () => {
      const { relay, admin, keeper } = await askFirstRoom()
      const ada = await inRoom(relay, keeper, admin, 'Ada')
      // Tally's connection goes deaf on demand, as a device away hears nothing.
      let deaf = false
      const tallyTransport = () => {
        const inner = new SimTransport(relay)
        return {
          publish: (e: Parameters<SimTransport['publish']>[0]) => inner.publish(e),
          subscribe: (filters: Parameters<SimTransport['subscribe']>[0], onEvent: Parameters<SimTransport['subscribe']>[1], onEose?: () => void) =>
            inner.subscribe(filters, (event) => { if (!deaf) onEvent(event) }, onEose),
          close: () => inner.close(),
        }
      }
      const joining = RoomAgent.join({ link: keeper.url, name: 'Tally', identity: localIdentity(generateSecretKey()), transport: tallyTransport, announceJitterMs: 0, epochRequestTimeoutMs: 2_000 })
      await answer(ada, (await card(ada, 'Tally')).id, 'let in')
      const tally = await joining
      const bob = knock(relay, keeper, { name: 'Bob', identity: localIdentity(generateSecretKey()) })
      await answer(ada, (await card(ada, 'Bob')).id, 'let in')
      const bobIn = await inRoom(relay, keeper, localIdentity(generateSecretKey()), 'Bob', await bob)
      await settleUntil(() => keeper.roster().length >= 4)

      // Away while Bob is removed: Tally hears neither the rekey nor the
      // chat. Back, the next rekey is sealed under a key Tally never had.
      deaf = true
      await keeper.remove(bobIn.participant)
      await settle()
      deaf = false
      await keeper.session.rekey({ authoritySk: keeper.keeperState!.inviterSk })
      await settleUntil(() => tally.session.epoch === 3, 100)
      expect(tally.session.epoch).toBe(3)
      expect(tally.session.removed.has(bobIn.participant)).toBe(true)
      // Nobody but the keeper was asked.
      expect(relay.published.filter((e) => e.kind === KINDS.MEMBER_EPOCH_REQUEST && e.pubkey === tally.device)).toEqual([])
      await ada.chat.send('after Bob')
      await settleUntil(() => tally.chat.messages().some((m) => m.text === 'after Bob'))
      expect(tally.chat.messages().map((m) => m.text)).toContain('after Bob')
      await Promise.all([tally.leave(), bobIn.leave(), ada.leave(), keeper.leave()])
    }, 15_000)
  })
})
