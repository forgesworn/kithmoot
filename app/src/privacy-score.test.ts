import { DEFAULT_STUN_URLS } from '../../src/ice-defaults.js'
import { expect, test } from 'vitest'
import { privacyStunRoute, privacyChecks, privacyIceHosts, roomPrivacyChecks, type PrivacyRoute } from './privacy-score.js'

const publicRoute: PrivacyRoute = { trust: 'public', service: 'Public' }
const controlled: PrivacyRoute = { trust: 'controlled', service: 'Your server' }
const chosen: PrivacyRoute = { trust: 'chosen', service: 'Chosen server' }
const off: PrivacyRoute = { trust: 'off', service: 'Off' }
const calls = { hideIp: false, stun: publicRoute, turn: publicRoute }
const privateCalls = { hideIp: true, stun: off, turn: controlled }
const total = (checks: { points: number }[]) => checks.reduce((sum, check) => sum + check.points, 0)

test('device privacy includes the operators for STUN, TURN, message relays and storage', () => {
  expect(total(privacyChecks({ ...calls, relays: publicRoute, files: publicRoute,
    publicAccountNetwork: true, publicProfiles: true, deliveryReceipts: true }))).toBe(55)
  const privateDevice = { ...privateCalls, relays: off, files: off,
    publicAccountNetwork: false, publicProfiles: false, deliveryReceipts: false }
  expect(total(privacyChecks(privateDevice))).toBe(90)
  expect(total(privacyChecks({ ...privateDevice, turn: publicRoute }))).toBe(85)
  expect(total(privacyChecks({ ...privateDevice, turn: chosen }))).toBe(87)
  expect(total(privacyChecks({ ...privateDevice, turn: { ...controlled, trust: 'controlled-fallback' } }))).toBe(88)
  expect(total(privacyChecks({ ...privateDevice, files: controlled }))).toBe(88)
})

test('room privacy distinguishes public relays, selected storage and disabled uploads', () => {
  expect(total(roomPrivacyChecks('link', false, publicRoute, publicRoute, calls))).toBe(30)
  expect(total(roomPrivacyChecks('approved', false, publicRoute, publicRoute, calls))).toBe(45)
  expect(total(roomPrivacyChecks('members', true, controlled, chosen, privateCalls))).toBe(85)
  expect(total(roomPrivacyChecks('members', true, controlled, off, privateCalls))).toBe(90)
})

test('ICE route descriptions show hosts without credentials or URL parameters', () => {
  expect(privacyIceHosts([
    'stun:STUN.example.org.',
    'turns:relay.example.org:5349?transport=tcp',
    'turn:relay.example.org:3478',
    'turn:secret@invalid.example',
    'turn:login:secret@invalid.example',
    'turn:host.example/?token=secret',
  ])).toEqual(['stun.example.org', 'relay.example.org'])
})

test('counts who answers STUN: a public server, the person’s own, or nobody', () => {
  const points = (route: ReturnType<typeof privacyStunRoute>) =>
    roomPrivacyChecks('link', false, publicRoute, publicRoute, { ...calls, stun: route }).find(check => check.label === 'STUN address discovery')
  const standard = privacyStunRoute(DEFAULT_STUN_URLS, false)
  expect(standard).toEqual({ trust: 'public', service: 'Includes public STUN · Cloudflare (stun.cloudflare.com).' })
  expect(points(standard)).toMatchObject({ points: 0, max: 3 })
  expect(points(standard)!.detail).toContain('can see your IP address')
  expect(privacyStunRoute(['stun:stun.example.org', 'stun:stun.l.google.com:19302'], false).trust).toBe('public')
  const own = privacyStunRoute(['stun:stun.example.org:3478', 'turn:relay.example.org'], false)
  expect(own).toEqual({ trust: 'chosen', service: 'Configured STUN · stun.example.org.' })
  expect(points(own)!.points).toBe(1)
  expect(points(privacyStunRoute([], true))).toMatchObject({ points: 3, detail: 'STUN is off on this device.' })
  expect(privacyStunRoute([], false).trust).toBe('unknown')
})
