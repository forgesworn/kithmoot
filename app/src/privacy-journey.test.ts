import { describe, expect, it } from 'vitest'
import { devicePrivacyJourney, KEEPER_CANNOT_ASK, KEEPER_NEEDS_UPDATE, ONLY_ROOM_ADMINS, privacyAgentPrompt, privacyLevel, roomPrivacyJourney, WAITING_FOR_KEEPER, type KeeperAskFirst, type RoomDoor, type RoomPowers } from './privacy-journey.js'
import type { CallPrivacy, PrivacyRoute, PrivacyTrust } from './privacy-score.js'
import type { StepSwitch } from './privacy-switch.js'

const route = (trust: PrivacyTrust): PrivacyRoute => ({ trust, service: 'test-service.example' })
const pub = route('public')
const off = route('off')
const own = route('controlled')
const chosen = route('chosen')
const direct: CallPrivacy = { hideIp: false, stun: pub, turn: pub }
const relayOnly: CallPrivacy = { hideIp: true, stun: off, turn: own }

const device = { calls: direct, files: pub, relays: pub, publicProfiles: true, deliveryReceipts: true, publicAccountNetwork: true }
const member: RoomPowers = { door: 'walk-in', maker: false, move: false, recover: false, relays: true, calls: true, keeper: false, node: false }
const askOff: StepSwitch = { setting: 'askFirst', label: 'Ask before letting people in', on: false, status: 'ready' }
const askLocked: StepSwitch = { ...askOff, status: 'locked', note: 'Only the person who made this room can change this.' }
const room = { calls: direct, files: pub, relays: pub, admission: 'link' as const, quiet: false, deliveryReceipts: true, textOnly: false, powers: member }

describe('the privacy dial', () => {
  it('starts at one, and marks future preparations before all previous levels are configured', () => {
    const start = devicePrivacyJourney(device)
    expect(start).toHaveLength(11)
    expect(privacyLevel(start)).toBe(1)
    const prepared = devicePrivacyJourney({ ...device, calls: relayOnly, files: off })
    expect(prepared.map(step => step.achieved)).toEqual([
      true, false, false, true, true, false, true, false, false, false, false,
    ])
    expect(privacyLevel(prepared)).toBe(1)
    expect(privacyLevel(devicePrivacyJourney({ ...device, calls: relayOnly, files: off, publicProfiles: false, deliveryReceipts: false }))).toBe(5)
  })

  it('credits a chosen server without claiming it is controlled or that its fallback is private', () => {
    const ready = { ...device, relays: off, publicProfiles: false, deliveryReceipts: false, publicAccountNetwork: false }
    for (const turn of [chosen, route('controlled-fallback')]) {
      const milestones = devicePrivacyJourney({ ...ready, calls: { ...relayOnly, turn }, files: own })
      expect(privacyLevel(milestones)).toBe(7)
      expect(milestones[7]!.requirements?.map(check => check.ready)).toEqual([true, true, false])
    }
    const milestones = devicePrivacyJourney({ ...ready, calls: relayOnly, files: own })
    expect(privacyLevel(milestones)).toBe(8)
    expect(milestones.slice(8).every(step => step.future && !step.achieved)).toBe(true)
    expect(milestones[10]!.step).toContain('100/100')
  })

  it('keeps the room policy independent and describes the text-only scope accurately', () => {
    expect(privacyLevel(roomPrivacyJourney(room))).toBe(1)
    const textOnly = roomPrivacyJourney({
      ...room, admission: 'members', quiet: true, files: off, relays: own,
      textOnly: true, calls: { hideIp: true, turn: off, stun: off },
    })
    expect(privacyLevel(textOnly)).toBe(8)
    expect(textOnly[5]!.why).toContain('text only')
    expect(textOnly[6]!.action).toBeUndefined()
    expect(textOnly[7]!.requirements?.map(check => check.label)).toEqual([
      'Controlled message route', 'Controlled room storage or uploads off',
    ])
  })

  it('generates a scoped prompt with instructions to keep secrets out', () => {
    const milestone = roomPrivacyJourney(room)[3]!
    expect(privacyAgentPrompt(milestone, 'room')).toContain('This is for one room')
    expect(privacyAgentPrompt(milestone, 'room')).toContain('Keep real credentials and invitation links out')
    expect(privacyAgentPrompt(milestone, 'room')).not.toContain('test-service.example')
  })
})

it('leaves an unknown or failed relay open for setup in both dials', () => {
  for (const turn of [route('unknown'), { ...chosen, testFailed: true }]) {
    const calls = { ...relayOnly, turn }
    const personal = devicePrivacyJourney({ ...device, calls })
    const shared = roomPrivacyJourney({ ...room, calls })
    expect(personal[3]!.achieved).toBe(false)
    expect(shared[5]!.achieved).toBe(false)
    expect(personal[6]!.achieved).toBe(false)
    expect(shared[6]!.achieved).toBe(false)
  }
})

it('copies the outstanding checks without including device or room addresses', () => {
  const step = devicePrivacyJourney({ ...device, relays: own, files: pub })[7]!
  const prompt = privacyAgentPrompt(step, 'device', 8, true)
  expect(prompt).toContain('KithMoot Desktop')
  expect(prompt).toContain('Level 8 of 11')
  expect(prompt).toContain('Configured — Verified message relays')
  expect(prompt).toContain('Still needed — Controlled storage')
  expect(prompt).not.toContain('test-service.example')
  expect(privacyAgentPrompt(roomPrivacyJourney(room)[10]!, 'room', 11)).toContain('in development')
})

it('offers verification for configured steps and troubleshooting for a failed relay', () => {
  const ready = devicePrivacyJourney({ ...device, publicProfiles: false })[1]!
  const prompt = privacyAgentPrompt(ready, 'device', 2)
  expect(prompt).toContain('after reopening')
  expect(prompt).not.toContain('switch off')
  const failed = roomPrivacyJourney({ ...room, calls: { ...relayOnly, turn: { ...chosen, testFailed: true } } })[6]!
  expect(privacyAgentPrompt(failed, 'room', 7)).toContain('failed its last test')
})

describe('every open room step offers a control this person can use, or says who can', () => {
  const join = (door: RoomDoor, over: Partial<RoomPowers> = {}) => roomPrivacyJourney({ ...room, powers: { ...member, door, ...over } })[1]!
  const files = (over: Partial<RoomPowers> = {}) => roomPrivacyJourney({ ...room, powers: { ...member, ...over } })[4]!

  it('in a keeper room, admin or member, says only the keeper’s operator decides, with no button', () => {
    const step = join('keeper', { keeper: true })
    expect(step.achieved).toBe(false)
    expect(step.evidence).toBe('Anyone with the link can join. This room’s keeper lets them in.')
    expect(step.step).toBe('Only whoever runs this room’s keeper can change who can join.')
    expect(step.action).toBeUndefined()
    // Holding the room's key (an admin's device signed in as its maker) changes nothing here.
    expect(join('keeper', { keeper: true, maker: true, move: true }).action).toBeUndefined()
    // A keeper room keeps its sentence until its keeper's switch is wired.
    expect(join('keeper', { keeper: true, askFirst: askLocked }).toggle).toBeUndefined()
  })

  describe('a keeper room’s switch, from the keeper’s signed word', () => {
    const keeper = (askFirst: KeeperAskFirst, admission: 'approved' | 'link' = 'link') =>
      roomPrivacyJourney({ ...room, admission, powers: { ...member, door: 'keeper', keeper: true, keeperAskFirst: askFirst } })[1]!
    const heard = (on: boolean, can = true) => ({ state: { on, can }, silent: false, admin: true, otherAdmins: 0 })

    it('says nothing until the keeper is heard, and that it needs an update only on evidence', () => {
      const unheard = keeper({ silent: false, admin: true, otherAdmins: 0 })
      expect(unheard.toggle).toBeUndefined()
      expect(unheard.step).toBe('')
      expect(unheard.evidence).toBeUndefined()
      const old = keeper({ silent: true, admin: true, otherAdmins: 0 })
      expect(old.toggle).toBeUndefined()
      expect(old.step).toBe(KEEPER_NEEDS_UPDATE)
      expect(old.evidence).toBe('Anyone with the link can join. This room’s keeper lets them in.')
    })

    it('gives an admin the switch, off then on, met only by the signed state', () => {
      const off = keeper(heard(false))
      expect(off.achieved).toBe(false)
      expect(off.toggle).toMatchObject({ setting: 'askFirst', label: 'Ask before letting people in', on: false, status: 'ready' })
      expect(off.step).toBe('Turn it on to approve everyone who joins.')
      expect(off.evidence).toBe('Anyone with the link can join. This room’s keeper lets them in.')
      expect(off.action).toBeUndefined()
      const on = keeper(heard(true), 'approved')
      expect(on.achieved).toBe(true)
      expect(on.toggle).toMatchObject({ on: true, status: 'ready' })
      expect(on.evidence).toBe('Joining needs approval. This room’s keeper asks you about everyone new.')
      expect(keeper({ ...heard(true), otherAdmins: 2 }, 'approved').evidence).toBe('Joining needs approval. This room’s keeper asks you and 2 other admins about everyone new.')
      expect(keeper({ ...heard(true), otherAdmins: 1 }, 'approved').evidence).toBe('Joining needs approval. This room’s keeper asks you and 1 other admin about everyone new.')
    })

    it('shows the change under way, then what to do when it failed', () => {
      const pending = keeper({ ...heard(false), pendingTo: true })
      expect(pending.toggle).toMatchObject({ on: false, status: 'pending', to: true, note: WAITING_FOR_KEEPER })
      const failed = keeper({ ...heard(false), failed: 'This room’s keeper didn’t answer. It may be offline. Try again in a few minutes.' })
      expect(failed.toggle).toMatchObject({ on: false, status: 'failed', note: 'This room’s keeper didn’t answer. It may be offline. Try again in a few minutes.' })
    })

    it('locks it for a member, and for an admin whose keeper cannot ask first, each saying who can', () => {
      const member = keeper({ ...heard(true), admin: false }, 'approved')
      expect(member.toggle).toMatchObject({ on: true, status: 'locked', note: ONLY_ROOM_ADMINS })
      expect(member.step).toBe('')
      expect(member.evidence).toBe('Joining needs approval. This room’s keeper asks its admins about everyone new.')
      expect(keeper({ ...heard(false), admin: false }).toggle).toMatchObject({ on: false, status: 'locked', note: 'Only this room’s admins can change this.' })
      expect(keeper(heard(false, false)).toggle).toMatchObject({ status: 'locked', note: KEEPER_CANNOT_ASK })
    })
  })

  it('gives the maker the switch itself on the step, with no button to another page', () => {
    for (const door of ['device-open', 'device-asks', 'walk-in'] as const) {
      const step = join(door, { maker: true, move: true, askFirst: askOff })
      expect(step.achieved, door).toBe(false)
      expect(step.toggle, door).toEqual(askOff)
      expect(step.action, door).toBeUndefined()
      expect(step.step, door).toBe('Turn it on to approve everyone who joins.')
    }
    expect(join('device-open', { maker: true, askFirst: askOff }).evidence).toBe('Anyone with the link can join. This device lets them straight in.')
    expect(join('device-asks', { maker: true, askFirst: askOff }).evidence).toContain('Other members’ devices answer the link too')
    // Pending and failed are the caller's facts, passed through as they are.
    const pending = { ...askOff, status: 'pending' as const, to: true }
    expect(join('walk-in', { maker: true, askFirst: pending }).toggle).toEqual(pending)
  })

  it('shows everybody else the switch read-only, saying who can change it', () => {
    for (const door of ['device-asks', 'others', 'walk-in'] as const) {
      const step = join(door, { askFirst: askLocked })
      expect(step.action, door).toBeUndefined()
      expect(step.toggle, door).toEqual(askLocked)
      expect(step.step, door).toBe('')
    }
    expect(join('walk-in', { askFirst: askLocked }).evidence).toBe('Anyone with the link can join without asking.')
    expect(join('others', { askFirst: askLocked }).evidence).toBe('Anyone with the link can ask to join. Other members’ devices let them in.')
  })

  it('keeps the way that can for a maker whose room cannot change here', () => {
    expect(join('walk-in', { maker: true, move: true }).action).toBe('moveRoom')
    expect(join('walk-in', { maker: true })).toMatchObject({ action: 'pairNode', actionLabel: 'Pair your node' })
    expect(join('walk-in').step).toBe('Only the person who made this room can change who can join.')
    expect(join('bothy').action).toBeUndefined()
    expect(join('bothy').step).toContain('Invitations are off on this Bothy route')
    expect(join('bothy', { askFirst: askLocked }).toggle).toBeUndefined()
  })

  it('keeps the switch on a room whose link knocks, met while it asks', () => {
    const owner = (admission: 'approved' | 'link', over: Partial<RoomPowers>) =>
      roomPrivacyJourney({ ...room, admission, powers: { ...member, door: 'owner', ...over } })[1]!
    const asks = owner('approved', { maker: true, askFirst: { ...askOff, on: true } })
    expect(asks.achieved).toBe(true)
    expect(asks.toggle).toMatchObject({ on: true, status: 'ready' })
    // Said only where it is true: a device holding the room's key as its maker.
    expect(asks.evidence).toBe('Joining needs your approval. This device lets people in while the room is open on it.')
    expect(owner('approved', { askFirst: { ...askLocked, on: true } }).evidence).toBe('Joining needs approval from the person who made this room.')
    const open = owner('link', { maker: true, askFirst: askOff })
    expect(open.achieved).toBe(false)
    expect(open.evidence).toBe('Anyone with the link can join. This device lets them straight in.')
    expect(open.step).toBe('Turn it on to approve everyone who joins.')
    expect(owner('link', { askFirst: askLocked }).evidence).toBe('Anyone with the link can join. The person who made this room lets them straight in.')
  })

  it('offers the shared-key replacement only where it can run', () => {
    expect(join('legacy', { recover: true })).toMatchObject({ action: 'replaceKey', actionLabel: 'Replace this room’s shared key' })
    expect(join('legacy').action).toBeUndefined()
    expect(join('legacy').step).toContain('Start a new room')
  })

  it('shows no button on a met join step', () => {
    for (const admission of ['members', 'approved'] as const) {
      const step = roomPrivacyJourney({ ...room, admission, powers: { ...member, door: 'device-open' } })[1]!
      expect(step.achieved).toBe(true)
      expect(step.action).toBeUndefined()
    }
  })

  it('directs room owners to storage controls and gives members and keeper rooms separate guidance', () => {
    expect(files().action).toBeUndefined()
    expect(files().step).toBe('Ask the room owner about shared storage. If everyone chooses their own server, choose yours in Settings.')
    expect(files({ maker: true }).step).toBe('Open Files and voice notes to choose a server, who can use it and an upload limit per device. If you already set this up, use the same device.')
    expect(files({ maker: true, node: true }).step).toBe(files({ maker: true }).step)
    expect(files({ keeper: true, maker: true }).step).toContain('Only whoever runs this room’s keeper')
    const services = roomPrivacyJourney({ ...room, relays: own, calls: relayOnly })[7]!
    expect(services.requirements?.find(check => !check.ready)).toMatchObject({ label: 'Controlled room storage or uploads off' })
    expect(services.requirements?.every(check => check.label !== 'Controlled room storage or uploads off' || !check.action)).toBe(true)
    expect(services.action).toBeUndefined()
    expect(services.step).toBe(files().step)
  })

  it('in a node room offers no device settings the node’s route and calls ignore', () => {
    const node = { ...member, door: 'walk-in' as const, relays: false, calls: false, node: true }
    const chosenNode = route('chosen')
    const milestones = roomPrivacyJourney({ ...room, admission: 'approved', deliveryReceipts: false, relays: chosenNode, files: off, calls: { hideIp: true, stun: off, turn: chosenNode }, powers: node })
    for (const index of [1, 3, 4, 5, 6]) expect(milestones[index]!.action, `level ${index + 1}`).toBeUndefined()
    expect(milestones.slice(0, 7).every(step => step.achieved)).toBe(true)
    const services = milestones[7]!
    expect(services.achieved).toBe(false)
    expect(services.action).toBeUndefined()
    expect(services.step).toBe('Only whoever runs this room’s node controls its route.')
    expect(services.requirements?.some(check => check.action)).toBe(false)
  })

  it('keeps room routes and call relays where this device’s settings apply', () => {
    const milestones = roomPrivacyJourney(room)
    expect(milestones[3]).toMatchObject({ action: 'roomRoutes', actionLabel: 'Review room routes' })
    expect(milestones[5]).toMatchObject({ action: 'calls' })
    expect(milestones[6]).toMatchObject({ action: 'turn', actionLabel: 'Review call relays' })
    expect(milestones[7]).toMatchObject({ action: 'roomRoutes' })
  })
})
