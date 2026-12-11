import { describe, expect, it } from 'vitest'
import { PRIVACY_BENCHMARK, scorePrivacyProfile } from './privacy-benchmark.js'

describe('privacy benchmark edition 2', () => {
  it('scores the evidence table using the same published weights for each setup', () => {
    const actual = Object.fromEntries(PRIVACY_BENCHMARK.profiles.map(profile => {
      const score = scorePrivacyProfile(profile)
      expect(score.messaging.reduce((sum, group) => sum + group.max, 0)).toBe(85)
      expect(score.callingMax).toBe(15)
      expect(Object.keys(profile.sources).length).toBeGreaterThan(0)
      return [profile.id, [score.messageScore, score.callPoints, score.total]]
    }))
    expect(actual).toEqual({
      sms: [0, null, null],
      'telegram-cloud': [0, 7, 7],
      'telegram-secret': [29, 7, 32],
      whatsapp: [47, 5, 45],
      messenger: [47, 5, 45],
      signal: [56, 8, 56],
      'kithmoot-default': [59, 7, 57],
      'kithmoot-private-invitations': [66, null, null],
      anagram: [62, 12, 65],
      'white-noise': [76, null, null],
      'bitchat-mesh': [82, null, null],
      'bitchat-internet': [74, null, null],
      briar: [94, null, null],
    })
  })

  it('keeps unverified calling checks distinct from unavailable calls', () => {
    const whatsapp = PRIVACY_BENCHMARK.profiles.find(profile => profile.id === 'whatsapp')!
    const briar = PRIVACY_BENCHMARK.profiles.find(profile => profile.id === 'briar')!
    expect(scorePrivacyProfile(whatsapp).callChecks?.map(check => check.points)).toEqual([5, null, 0, 0, null])
    expect(scorePrivacyProfile(briar).callChecks).toBeNull()
  })

  it('provides sourced auditability evidence for every app in the comparison', () => {
    const apps = new Set(PRIVACY_BENCHMARK.profiles.map(profile => profile.app))
    expect(new Set(Object.keys(PRIVACY_BENCHMARK.auditability))).toEqual(apps)
    for (const evidence of Object.values(PRIVACY_BENCHMARK.auditability)) {
      expect(Object.keys(evidence.sources).length).toBeGreaterThan(0)
    }
  })

  it('reports the maximum unresolved credit without adding it to the score', () => {
    const messenger = PRIVACY_BENCHMARK.profiles.find(profile => profile.id === 'messenger')!
    const signal = PRIVACY_BENCHMARK.profiles.find(profile => profile.id === 'signal')!
    const briar = PRIVACY_BENCHMARK.profiles.find(profile => profile.id === 'briar')!
    expect(scorePrivacyProfile(messenger)).toMatchObject({ unverifiedPoints: 12, total: 45 })
    expect(scorePrivacyProfile(signal)).toMatchObject({ unverifiedPoints: 2, total: 56 })
    expect(scorePrivacyProfile(briar)).toMatchObject({ unverifiedPoints: 0, total: null })
  })

  it('requires full file, relationship and calling credit for 100 overall', () => {
    const privateInvitations = PRIVACY_BENCHMARK.profiles.find(profile => profile.id === 'kithmoot-private-invitations')!
    const targetMessaging = {
      ...privateInvitations.messaging,
      keys: { forwardSecrecy: 5, removal: 5 },
      control: { replaceableDelivery: 5, messageRoute: 5, fileRoute: 4 },
      metadata: { discovery: 5, relationships: 3, network: 5 },
    }
    const fullCalling = { callMedia: 5, discoveryOperator: 2, mediaOperator: 3, peerIp: 3, signalling: 2 }
    const target = { ...privateInvitations, messaging: targetMessaging, calling: fullCalling }
    expect(scorePrivacyProfile(target)).toMatchObject({ messageScore: 96, callPoints: 15, total: 97 })

    const deviceFiles = { ...targetMessaging, control: { ...targetMessaging.control, fileRoute: 5 } }
    expect(scorePrivacyProfile({ ...target, messaging: deviceFiles })).toMatchObject({ messageScore: 98, total: 98 })

    const fullMessaging = { ...deviceFiles, metadata: { ...deviceFiles.metadata, relationships: 5 } }
    expect(scorePrivacyProfile({ ...target, messaging: fullMessaging, calling: null })).toMatchObject({ messageScore: 100, total: null })
    expect(scorePrivacyProfile({ ...target, messaging: fullMessaging })).toMatchObject({ messageScore: 100, callPoints: 15, total: 100 })
  })
})
