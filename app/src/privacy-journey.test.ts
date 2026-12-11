import { describe, expect, it } from 'vitest'
import { devicePrivacyJourney, privacyAgentPrompt, privacyLevel, roomPrivacyJourney } from './privacy-journey.js'
import type { CallPrivacy, PrivacyRoute, PrivacyTrust } from './privacy-score.js'

const route = (trust: PrivacyTrust): PrivacyRoute => ({ trust, service: 'test-service.example' })
const pub = route('public')
const off = route('off')
const own = route('controlled')
const chosen = route('chosen')
const direct: CallPrivacy = { hideIp: false, stun: pub, turn: pub }
const relayOnly: CallPrivacy = { hideIp: true, stun: off, turn: own }

const device = { calls: direct, files: pub, relays: pub, publicProfiles: true, deliveryReceipts: true, publicAccountNetwork: true }
const room = { calls: direct, files: pub, relays: pub, admission: 'link' as const, quiet: false, deliveryReceipts: true, textOnly: false }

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
