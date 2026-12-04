import { describe, expect, it } from 'vitest'
import { callBellListenTags, type CallBell, type CallBellState } from '../../src/call-bell.js'
import { bellOutcome, bellTagsDiffer, isNodeRoomForBells, nextBellTagChange, removedForBells, SavedRoomRing, savedRoomRingSkip, type SavedRoomRingFacts, type BellCaller } from './saved-room-ring.js'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { encodeNodeRoomLink, signNodeRoom } from '@forgesworn/fold-kit/node-room'
import { memoryDeviceStore } from './device-store.js'
import { NODE_ROOM_PREFIX } from './node-rooms.js'
import { encodeRoomLink } from '../../src/link.js'
import { createRoomInvitation } from '../../src/invitation.js'
import { deriveRoom } from '../../src/room.js'

const NOW = 1_800_000_000
const SELF = 'a'.repeat(64)
const SELF_DEVICE = 'b'.repeat(64)
const BOB = 'c'.repeat(64)
const BOB_DEVICE = 'd'.repeat(64)
const OTHER_OWN_DEVICE = 'e'.repeat(64)
const CALL = '1'.repeat(32)
const LATER_CALL = '2'.repeat(32)

function bell(state: CallBellState, device = BOB_DEVICE, id = CALL, since = NOW - 5): CallBell {
  return { state, call: { id, since }, device, createdAt: NOW }
}
const self = { device: SELF_DEVICE, participant: SELF }
const bob: BellCaller = { participant: BOB, name: 'Bob' }
const me: BellCaller = { participant: SELF }

describe('which saved rooms listen for bells', () => {
  const ok: SavedRoomRingFacts = { networkOn: true, open: false, saved: true, ended: false, awaitingApproval: false, removed: false, nodeRoom: false, relays: ['wss://relay.example'] }

  it('a saved public-relay room that is not open listens', () => {
    expect(savedRoomRingSkip(ok)).toBeUndefined()
  })

  // Condition 1: the conditions watchKnownRoom uses.
  it('nothing listens in Private invitations mode', () => {
    expect(savedRoomRingSkip({ ...ok, networkOn: false })).toBe('network-off')
  })
  it('a room awaiting key-rotation approval does not listen', () => {
    expect(savedRoomRingSkip({ ...ok, awaitingApproval: true })).toBe('awaiting-approval')
  })
  it('an ended, closed or retired room does not listen', () => {
    expect(savedRoomRingSkip({ ...ok, ended: true })).toBe('ended')
  })
  it('the open room is left to the open room', () => {
    expect(savedRoomRingSkip({ ...ok, open: true })).toBe('open')
  })

  // Condition 2: what Android skips.
  it('a room this person was removed from does not listen', () => {
    expect(savedRoomRingSkip({ ...ok, removed: true })).toBe('removed')
  })
  it('a Tor-only room does not listen', () => {
    expect(savedRoomRingSkip({ ...ok, relays: ['ws://abcdefghijklmnop.onion'] })).toBe('anonymous')
    expect(savedRoomRingSkip({ ...ok, relays: ['wss://relay.example', 'ws://abcdefghijklmnop.onion/'] })).toBe('anonymous')
  })
  it('a room not in this account\'s list does not listen', () => {
    expect(savedRoomRingSkip({ ...ok, saved: false })).toBe('not-saved')
  })

  // Condition 4: node rooms never go near a public relay.
  it('a node room does not listen on public relays', () => {
    expect(savedRoomRingSkip({ ...ok, nodeRoom: true })).toBe('node-room')
  })
  it('reads a node room from its node link, or from a node record kept for a room moved to a node, and nothing else', () => {
    const store = memoryDeviceStore()
    const secret = new Uint8Array(32).fill(9)
    const { roomId } = deriveRoom(secret)
    const event = signNodeRoom({ authoritySk: generateSecretKey(), room: roomId, origin: 'https://node.example', serviceKey: getPublicKey(generateSecretKey()), now: NOW })
    const nodeLink = encodeNodeRoomLink('https://example.test/j/', event, NOW)
    expect(isNodeRoomForBells({ roomId, link: nodeLink, openedAt: NOW }, store)).toBe(true)
    expect(savedRoomRingSkip({ ...ok, nodeRoom: isNodeRoomForBells({ roomId, link: nodeLink, openedAt: NOW + 0.5 }, store) })).toBe('node-room')

    const publicLink = encodeRoomLink('https://example.test/j/', { invitation: createRoomInvitation(true).invitation, relays: ['wss://relay.example'], iceUrls: [] })
    expect(isNodeRoomForBells({ roomId, link: publicLink, openedAt: NOW }, store)).toBe(false)
    // Moved to a node: the old public link stays, the node record says where it went.
    store.set(NODE_ROOM_PREFIX + SELF + '.' + roomId, '{}')
    expect(isNodeRoomForBells({ roomId, link: publicLink, openedAt: NOW }, store)).toBe(true)
    expect(isNodeRoomForBells({ roomId, link: 'not a link', openedAt: NOW }, memoryDeviceStore())).toBe(false)
  })

  it('the public route never takes a node room, whatever else holds', () => {
    // Every other fact allows it: the node-room skip alone keeps its tags off public relays.
    expect(savedRoomRingSkip({ ...ok, nodeRoom: true, route: 'public', ringAllowed: true, nodeAccess: true })).toBe('node-room')
    expect(savedRoomRingSkip({ ...ok, nodeRoom: true, relays: ['wss://node.example/relay'] })).toBe('node-room')
  })

  // The node route: a node room asked on its own node only.
  describe('on the node route', () => {
    const node: SavedRoomRingFacts = { ...ok, route: 'node', nodeRoom: true, relays: ['wss://node.example/relay'], ringAllowed: true, nodeAccess: true }
    it('a saved node room that may ring, with a grant held, listens', () => {
      expect(savedRoomRingSkip(node)).toBeUndefined()
    })
    it('takes no room that is not on a node', () => {
      expect(savedRoomRingSkip({ ...node, nodeRoom: false })).toBe('not-node-room')
    })
    it('opens nothing for a room that may not ring: notifications off, muted or set to Nothing', () => {
      expect(savedRoomRingSkip({ ...node, ringAllowed: false })).toBe('muted')
      expect(savedRoomRingSkip({ ...node, ringAllowed: undefined })).toBe('muted')
    })
    it('opens nothing without a grant this device holds', () => {
      expect(savedRoomRingSkip({ ...node, nodeAccess: false })).toBe('no-access')
      expect(savedRoomRingSkip({ ...node, nodeAccess: undefined })).toBe('no-access')
    })
    it('keeps every condition the public route has', () => {
      expect(savedRoomRingSkip({ ...node, networkOn: false })).toBe('network-off')
      expect(savedRoomRingSkip({ ...node, open: true })).toBe('open')
      expect(savedRoomRingSkip({ ...node, saved: false })).toBe('not-saved')
      expect(savedRoomRingSkip({ ...node, ended: true })).toBe('ended')
      expect(savedRoomRingSkip({ ...node, awaitingApproval: true })).toBe('awaiting-approval')
      expect(savedRoomRingSkip({ ...node, removed: true })).toBe('removed')
      expect(savedRoomRingSkip({ ...node, relays: ['ws://abcdefghijklmnop.onion'] })).toBe('anonymous')
    })
  })

  it('reads removal from any rekey this device kept, whatever the case', () => {
    expect(removedForBells(SELF, undefined, undefined)).toBe(false)
    expect(removedForBells(SELF, [BOB], [])).toBe(false)
    expect(removedForBells(SELF, [BOB], [SELF.toUpperCase()])).toBe(true)
    expect(removedForBells(SELF.toUpperCase(), [SELF])).toBe(true)
    expect(savedRoomRingSkip({ ...ok, removed: removedForBells(SELF, undefined, [SELF]) })).toBe('removed')
    // No identity yet: nobody is removed.
    expect(removedForBells('', [''])).toBe(false)
  })
})

describe('what a bell means here (Android outcomeFor)', () => {
  it('a bell this device rang itself is ignored', () => {
    expect(bellOutcome(bell('start', SELF_DEVICE), self, bob)).toEqual({ type: 'ignore', reason: 'own-device' })
    expect(bellOutcome(bell('end', SELF_DEVICE.toUpperCase()), self, undefined)).toEqual({ type: 'ignore', reason: 'own-device' })
  })
  it('a start from anybody else rings, with the caller when known', () => {
    expect(bellOutcome(bell('start'), self, bob)).toEqual({ type: 'ring', callId: CALL, since: NOW - 5, caller: bob })
    expect(bellOutcome(bell('start'), self, undefined)).toEqual({ type: 'ring', callId: CALL, since: NOW - 5 })
  })
  it('a call another of this person\'s devices started does not ring here', () => {
    expect(bellOutcome(bell('start', OTHER_OWN_DEVICE), self, me)).toEqual({ type: 'ignore', reason: 'own-person' })
    expect(bellOutcome(bell('start', OTHER_OWN_DEVICE), self, { participant: SELF.toUpperCase() })).toEqual({ type: 'ignore', reason: 'own-person' })
  })
  it('an end stops the ring for that call, whoever is resolved', () => {
    expect(bellOutcome(bell('end'), self, undefined)).toEqual({ type: 'end', callId: CALL })
    expect(bellOutcome(bell('end', OTHER_OWN_DEVICE), self, me)).toEqual({ type: 'end', callId: CALL })
  })
  it('an answer on another of this person\'s devices stops the ring as answered elsewhere', () => {
    expect(bellOutcome(bell('answer', OTHER_OWN_DEVICE), self, me)).toEqual({ type: 'answered-elsewhere', callId: CALL })
  })
  it('an answer from somebody else, or nobody known, changes nothing', () => {
    expect(bellOutcome(bell('answer'), self, bob)).toEqual({ type: 'ignore', reason: 'other-answer' })
    expect(bellOutcome(bell('answer'), self, undefined)).toEqual({ type: 'ignore', reason: 'other-answer' })
  })
})

function ringer(over: { allowed?: boolean; storage?: Map<string, string> } = {}) {
  let clock = NOW
  const log: string[] = []
  const timers: Array<{ run: () => void; at: number; cleared: boolean }> = []
  const storage = over.storage
  const ring = new SavedRoomRing({
    now: () => clock,
    allowed: () => over.allowed ?? true,
    startSound: room => log.push(`sound ${room}`),
    stopSound: room => log.push(`quiet ${room}`),
    alert: (room, call, caller) => log.push(`alert ${room} ${call.slice(0, 4)} ${caller?.name ?? 'Somebody'}`),
    closeAlert: (room, call) => log.push(`close ${room} ${call.slice(0, 4)}`),
    ...(storage ? { storage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v) } } : {}),
    setTimer: (run, ms) => { const timer = { run, at: clock * 1000 + ms, cleared: false }; timers.push(timer); return timer },
    clearTimer: timer => { (timer as { cleared: boolean }).cleared = true },
  })
  const advance = (seconds: number) => {
    clock += seconds
    for (const timer of timers) if (!timer.cleared && timer.at <= clock * 1000) { timer.cleared = true; timer.run() }
  }
  return { ring, log, advance }
}
const ringFor = (id = CALL, since = NOW - 5) => bellOutcome(bell('start', BOB_DEVICE, id, since), self, bob)

describe('ringing a saved room', () => {
  it('rings once per call, with sound and alert, however often the relays replay its start', () => {
    const { ring, log } = ringer()
    expect(ring.bell('r', ringFor())).toBe('rang')
    expect(ring.bell('r', ringFor())).toBeUndefined()
    expect(log).toEqual(['sound r', 'alert r 1111 Bob'])
    expect(ring.ringing('r')).toBe(CALL)
  })

  it('an end stops the ring for that call id only', () => {
    const { ring, log } = ringer()
    ring.bell('r', ringFor())
    expect(ring.bell('r', { type: 'end', callId: LATER_CALL })).toBeUndefined()
    expect(ring.ringing('r')).toBe(CALL)
    expect(ring.bell('r', { type: 'end', callId: CALL })).toBe('ended')
    expect(log.slice(-2)).toEqual(['quiet r', 'close r 1111'])
    expect(ring.ringing('r')).toBeUndefined()
  })

  it('an end heard before its start keeps the call from ringing at all', () => {
    const { ring, log } = ringer()
    ring.bell('r', { type: 'end', callId: CALL })
    expect(ring.bell('r', ringFor())).toBeUndefined()
    expect(log).toEqual([])
  })

  it('an answer on another of this person\'s devices stops the ring for that call', () => {
    const { ring, log } = ringer()
    ring.bell('r', ringFor())
    expect(ring.bell('r', { type: 'answered-elsewhere', callId: CALL })).toBe('answered-elsewhere')
    expect(log.slice(-2)).toEqual(['quiet r', 'close r 1111'])
    // And it does not come back on a replay of the start.
    expect(ring.bell('r', ringFor())).toBeUndefined()
  })

  it('rings only within the minute from the call\'s since, and gives up when it runs out', () => {
    const { ring, log, advance } = ringer()
    expect(ring.bell('r', ringFor(CALL, NOW - 61))).toBeUndefined()
    expect(log).toEqual([])
    expect(ring.bell('r', ringFor(LATER_CALL, NOW - 50))).toBe('rang')
    advance(9)
    expect(ring.ringing('r')).toBe(LATER_CALL)
    advance(1)
    expect(ring.ringing('r')).toBeUndefined()
    expect(log.slice(-2)).toEqual(['quiet r', 'close r 2222'])
  })

  it('a muted room, or one set to Nothing, does not ring', () => {
    const { ring, log } = ringer({ allowed: false })
    expect(ring.bell('r', ringFor())).toBeUndefined()
    expect(log).toEqual([])
  })

  it('opening the room hands the ring over: it stops here and the open room takes over', () => {
    const { ring, log } = ringer()
    ring.bell('r', ringFor())
    expect(ring.stopRoom('r')).toBe('opened')
    expect(log.slice(-2)).toEqual(['quiet r', 'close r 1111'])
    // Left again within the minute: the same call does not ring twice.
    expect(ring.bell('r', ringFor())).toBeUndefined()
  })

  it('a call the open room already saw never rings from the list', () => {
    const { ring, log } = ringer()
    ring.handled('r', CALL)
    expect(ring.bell('r', ringFor())).toBeUndefined()
    expect(log).toEqual([])
  })

  it('remembers what it dealt with across a reload, for the minute it matters', () => {
    const storage = new Map<string, string>()
    ringer({ storage }).ring.bell('r', ringFor())
    const again = ringer({ storage })
    expect(again.ring.bell('r', ringFor())).toBeUndefined()
    expect(again.log).toEqual([])
  })

  it('rooms ring independently', () => {
    const { ring, log } = ringer()
    ring.bell('r', ringFor())
    ring.bell('s', ringFor(LATER_CALL))
    ring.bell('r', { type: 'end', callId: CALL })
    expect(ring.ringing('s')).toBe(LATER_CALL)
    expect(log).toEqual(['sound r', 'alert r 1111 Bob', 'sound s', 'alert s 2222 Bob', 'quiet r', 'close r 1111'])
  })
})

describe('when the bell tags change', () => {
  const midnight = Math.floor(NOW / 86_400) * 86_400 + 86_400
  it('a minute before UTC midnight, then two minutes after', () => {
    expect(nextBellTagChange(midnight - 3600)).toBe(midnight - 60)
    expect(nextBellTagChange(midnight - 60)).toBe(midnight + 120)
    expect(nextBellTagChange(midnight + 30)).toBe(midnight + 120)
    expect(nextBellTagChange(midnight + 120)).toBe(midnight + 86_400 - 60)
  })
  it('agrees with callBellListenTags', () => {
    const key = new Uint8Array(32).fill(7)
    for (const at of [midnight - 3600, midnight - 61, midnight + 30, midnight + 119]) {
      const next = nextBellTagChange(at)
      expect(callBellListenTags(key, next - 1)).toEqual(callBellListenTags(key, at))
      expect(callBellListenTags(key, next)).not.toEqual(callBellListenTags(key, at))
      expect(bellTagsDiffer(at, next)).toBe(true)
    }
  })
})
