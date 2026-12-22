import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { generateSecretKey, getPublicKey, finalizeEvent } from 'nostr-tools/pure'
import { sha256 } from '@noble/hashes/sha2'
import { bytesToHex } from '@noble/hashes/utils'
import { RoomMessageTimers, signRoomMessageTimer, verifyRoomMessageTimer, MESSAGE_TIMER_SECONDS, type MessageTimerSeconds } from './room-message-timer.js'
import { encodeControl, decodeControl } from './control.js'
import { ChatLog, decodeChatEvent, encodeChatEvent } from './chat.js'
import { RoomSession } from './session.js'
import { CONTROL_CHANNEL } from './control.js'
import { ROOM_BOARD_CHANNEL } from './room-board-wire.js'
import { ASSIGNMENT_CHANNEL } from './assignments.js'
import { STATS_CHANNEL } from './stats-sharing.js'
import { chatEventDeadline } from './chat-expiry.js'
import { deriveRoom } from './room.js'
import { createDeviceCredential } from './credential.js'
import { localIdentity } from './identity.js'
import { SimRelay, SimTransport } from '../test/sim-relay.js'

const now = 1_800_000_000
const { roomId, roomKey } = deriveRoom(new Uint8Array(32).fill(8))
const authoritySk = generateSecretKey()
const authority = getPublicKey(authoritySk)
const signed = (seconds: MessageTimerSeconds, version = now) => signRoomMessageTimer({ roomId, version, seconds, authoritySk })

async function fixture() {
  const deviceSk = generateSecretKey()
  const credential = await createDeviceCredential({
    identity: localIdentity(generateSecretKey()), devicePubkey: getPublicKey(deviceSk), roomId, expiresAt: now + 7200,
  })
  const messageTimers = new RoomMessageTimers(roomId, authority)
  const relay = new SimRelay()
  const archive = { keep: vi.fn(), read: async () => [] }
  const clock = { time: now }
  const opts = { roomId, roomKey, deviceSk, credential, messageTimers, archive, now: () => clock.time, transport: new SimTransport(relay) }
  return { opts, clock, timers: messageTimers, relay }
}

describe('owner-signed room timer', () => {
  it('checks the shared wire vectors and accepts only the exact signed control shape', () => {
    const vector = JSON.parse(readFileSync(new URL('../vectors/room-message-timer-v1.json', import.meta.url), 'utf8'))
    for (const { payload, digest, control } of vector.settings) {
      expect(bytesToHex(sha256(new TextEncoder().encode(payload)))).toBe(digest)
      expect(verifyRoomMessageTimer(vector.roomId, vector.authority, decodeControl(encodeControl(control)))).toBe(true)
    }
    for (const seconds of MESSAGE_TIMER_SECONDS) {
      const timer = signed(seconds)
      expect(decodeControl(encodeControl(timer))).toEqual(timer)
      expect(verifyRoomMessageTimer(roomId, authority, timer)).toBe(true)
      expect(verifyRoomMessageTimer(roomId, authority, { ...timer, version: now + 1 })).toBe(false)
      expect(verifyRoomMessageTimer(roomId, authority, { ...timer, seconds: seconds ? 0 : 300 })).toBe(false)
      expect(verifyRoomMessageTimer('00'.repeat(32), authority, timer)).toBe(false)
      expect(verifyRoomMessageTimer(roomId, getPublicKey(generateSecretKey()), timer)).toBe(false)
    }
    for (const bad of [{ sig: 'a' }, { version: -1 }, { version: 1.5 }, { seconds: 1 }, { seconds: '300' }, { extra: 1 }]) {
      expect(decodeControl(JSON.stringify({ ...signed(300), ...bad }))).toBeNull()
    }
  })

  it('rejects stale and future updates, clock rollback and equal-version conflicts', () => {
    const state = new RoomMessageTimers(roomId, authority)
    expect(() => state.forSend(roomId, now)).toThrow()
    expect(state.apply(signed(0, now + 1), now)).toBe(false)
    expect(state.apply(signed(300), now)).toBe(true)
    expect(state.apply(signed(0, now - 1), now)).toBe(false)
    expect(state.apply(signed(300), now)).toBe(false)
    expect(state.forSend(roomId, now).seconds).toBe(300)
    expect(() => state.forSend(roomId, now - 1)).toThrow()
    expect(() => state.forSend('ab'.repeat(32), now)).toThrow()
    expect(state.apply(signed(0), now)).toBe(false)
    expect(() => state.forSend(roomId, now)).toThrow()
    expect(state.apply(signed(3600, now + 1), now + 1)).toBe(true)
    expect(state.forSend(roomId, now + 1).seconds).toBe(3600)
  })

  it('keeps the earlier room end, binds both deadlines and excludes internal streams', async () => {
    const { opts, timers } = await fixture()
    for (const channel of ['control', 'assignments', 'board', 'boards', 'minutes', 'agents', 'transcript']) {
      expect(() => new ChatLog({ ...opts, channel })).toThrow('only to conversation')
    }
    const log = new ChatLog({ ...opts, expiresAt: () => now + 20, channel: 'garden' })
    try {
      timers.apply(signed(300), now)
      const { message, event } = log.prepare('Test')
      expect(chatEventDeadline(event)).toBe(now + 20)
      expect(message.disappearsAt).toBe(now + 20)
      const read = { roomId, roomKey, channel: 'garden', now, messageTimers: timers }
      expect(decodeChatEvent(event, read)?.disappearsAt).toBe(now + 20)
      expect(decodeChatEvent(event, { ...read, messageTimers: undefined })).toBeNull()
      expect(decodeChatEvent(event, { ...read, now: now + 20 })).toBeNull()
      const { created_at, kind, content } = event
      const tags = event.tags.filter(tag => tag[0] !== 'expiration')
      expect(decodeChatEvent(finalizeEvent({ created_at, kind, content, tags }, opts.deviceSk), read)).toBeNull()
      expect(() => encodeChatEvent(message, { ...opts, expiresAt: now + 21 })).toThrow('Invalid disappearing')
    } finally { log.close() }
  })

  it('rejects incompatible history even when a late reader has since switched Off', async () => {
    const { opts, timers, clock, relay } = await fixture()
    const legacy = new ChatLog({ ...opts, messageTimers: undefined, archive: undefined })
    const incompatible = legacy.prepare('Missing deadline')
    legacy.close()
    timers.apply(signed(300), now)
    clock.time += 30
    timers.apply(signed(0, clock.time), clock.time)
    const log = new ChatLog(opts)
    try {
      relay.publish(incompatible.event)
      expect(log.acceptsRetainedEvent(incompatible.event)).toBe(false)
      expect(log.messages()).toEqual([])
      expect(opts.archive.keep).not.toHaveBeenCalled()
      expect(timers.accepts(roomId, now, now + 301)).toBe(false)
      expect(timers.accepts(roomId, now, now + 300)).toBe(true)
      expect(timers.accepts(roomId, clock.time, undefined)).toBe(true)
    } finally { log.close() }
  })

  it('keeps timed messages out of both archives and caps replies, edits and reactions even after Off', async () => {
    const { opts, timers, clock, relay } = await fixture()
    timers.apply(signed(300), now)
    const peerArchive = { keep: vi.fn(), read: async () => [] }
    const log = new ChatLog(opts)
    const peer = new ChatLog({ ...opts, transport: new SimTransport(relay), archive: peerArchive })
    try {
      const first = log.prepare('Short-lived')
      const unsupported = new ChatLog({ ...opts, transport: new SimTransport(relay), messageTimers: undefined })
      try {
        await first.publish()
        expect(unsupported.messages()).toEqual([])
      } finally { unsupported.close() }
      expect(peer.messages()[0]?.disappearsAt).toBe(now + 300)
      expect(peer.acceptsRetainedEvent(first.event)).toBe(false)
      expect(opts.archive.keep).not.toHaveBeenCalled()
      expect(peerArchive.keep).not.toHaveBeenCalled()
      const queued = log.prepare('Still waiting')
      clock.time += 60
      timers.apply(signed(0, clock.time), clock.time)
      await expect(queued.publish()).rejects.toThrow('timer changed')
      const { id, participant } = first.message
      for (const option of [{ replaces: id }, { retracts: id }, { replyTo: first.message },
        { reaction: { messageId: id, participant, emoji: '👍', active: true, revision: 1 } }]) {
        expect(chatEventDeadline(log.prepare('Reference', option).event)).toBe(now + 300)
      }
      const permanent = log.prepare('Stays')
      expect(chatEventDeadline(permanent.event)).toBeUndefined()
      await permanent.publish()
      expect(peerArchive.keep).toHaveBeenCalledOnce()
      clock.time = now + 300
      expect(peer.messages().map(m => m.text)).toEqual(['Stays'])
      expect(() => log.prepare('Too late', { replaces: id })).toThrow()
      await expect(first.publish()).rejects.toThrow()
    } finally { peer.close(); log.close() }
  })

  it('RoomSession.setMessageTimers applies timers only to conversation channels and never throws on room streams', async () => {
    const secret = new Uint8Array(32).fill(8)
    const relay = new SimRelay()
    const session = new RoomSession({
      transport: new SimTransport(relay),
      secret,
      identity: localIdentity(generateSecretKey()),
      deviceSk: generateSecretKey(),
      name: 'Owner',
      now: () => now,
      announceJitterMs: 0,
    })
    try {
      await session.join([], {})
      // Open room-stream and internal channels BEFORE attaching timers (matching desktop/web room boot).
      const control = session.channel(CONTROL_CHANNEL)
      session.channel(ROOM_BOARD_CHANNEL)
      session.channel(STATS_CHANNEL)
      const garden = session.channel('garden')

      const timers = new RoomMessageTimers(session.roomId, authority)
      timers.apply(signed(300), now)
      expect(() => session.setMessageTimers(timers)).not.toThrow()

      // Opening room streams AFTER timers are set must not throw either.
      expect(() => session.channel(ASSIGNMENT_CHANNEL)).not.toThrow()
      expect(() => session.channel('boards')).not.toThrow()

      expect(session.chat.prepare('Main').message.disappearsAt).toBe(now + 300)
      expect(garden.prepare('Garden').message.disappearsAt).toBe(now + 300)
      expect(control.prepare('Control').message.disappearsAt).toBeUndefined()
    } finally {
      await session.leave()
    }
  })
})
