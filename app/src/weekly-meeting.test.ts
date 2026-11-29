import { describe, expect, it } from 'vitest'
import { createRoomInvitation, encodeRoomLink } from '@forgesworn/fold-kit'
import { encodeNodeRoomLink, signNodeRoom } from '@forgesworn/fold-kit/node-room'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { readWeeklyLink, upcomingSession, weeklyCalendar, weeklyLink, type WeeklySchedule } from './weekly-meeting.js'

const base = 'https://rooms.example/j/'
const host = createRoomInvitation(true)
const room = new URL(encodeRoomLink(base, { invitation: host.invitation, relays: [], iceUrls: [] }))
const schedule: WeeklySchedule = { title: 'Thursday meeting', first: '2026-03-19T20:00', zone: 'Europe/London', minutes: 60 }
const occurrence = (now: string, details = schedule) => new Date(upcomingSession(details, Date.parse(now))).toISOString()

describe('weekly standing-room meetings', () => {
  it('keeps the first occurrence, the session in progress and the next host-local start over DST', () => {
    expect(occurrence('2026-02-01T00:00Z')).toBe('2026-03-19T20:00:00.000Z')
    expect(occurrence('2026-03-26T20:59:59Z')).toBe('2026-03-26T20:00:00.000Z')
    expect(occurrence('2026-03-26T21:00Z')).toBe('2026-04-02T19:00:00.000Z')
    expect(occurrence('2030-07-01T12:00Z')).toBe('2030-07-04T19:00:00.000Z')
  })
  it('skips a nonexistent recurrence and chooses the first occurrence of a repeated hour', () => {
    const sunday = { ...schedule, first: '2026-03-22T01:30' }
    expect(occurrence('2026-03-28T00:00Z', sunday)).toBe('2026-04-05T00:30:00.000Z')
    expect(occurrence('2026-10-24T00:00Z', sunday)).toBe('2026-10-25T00:30:00.000Z')
    expect(() => weeklyLink(room, { ...schedule, first: '2026-03-29T01:30' }, host.inviterSk)).toThrow(/clocks change/)
  })
  it('retains the original admission link and binds the schedule and room to the host signature', () => {
    const url = weeklyLink(room, schedule, host.inviterSk)
    expect(url.pathname).toBe('/n/weekly.html')
    expect(url.search).toBe('')
    expect(readWeeklyLink(url)).toMatchObject({ schedule, room })
    expect(() => weeklyLink(room, schedule, generateSecretKey())).toThrow()
    const another = createRoomInvitation(true)
    const otherRoom = new URL(encodeRoomLink(base, { invitation: another.invitation, relays: [], iceUrls: [] }))
    for (const [key, value] of [['minutes', '30'], ['invite', otherRoom.hash.slice(1)], ['invite', '//elsewhere.example/']]) {
      const changed = new URL(url)
      const fields = new URLSearchParams(changed.hash.slice(1))
      fields.set(key, value)
      changed.hash = fields.toString()
      expect(() => readWeeklyLink(changed)).toThrow()
    }
  })
  it('accepts a standing node room and refuses expiring node meetings and legacy room keys', () => {
    const key = generateSecretKey(), now = Math.floor(Date.now() / 1000)
    const details = { authoritySk: key, room: getPublicKey(generateSecretKey()), origin: 'https://node.example', serviceKey: getPublicKey(generateSecretKey()), now }
    const node = new URL(encodeNodeRoomLink(base, signNodeRoom(details), now))
    expect(readWeeklyLink(weeklyLink(node, schedule, key)).room.href).toBe(node.href)
    const expiring = new URL(encodeNodeRoomLink(base, signNodeRoom({ ...details, endsAt: now + 3600 }), now))
    expect(() => weeklyLink(expiring, schedule, key)).toThrow()
    const legacy = new URL(encodeRoomLink(base, { secret: generateSecretKey(), relays: [], iceUrls: [] }))
    expect(() => weeklyLink(legacy, schedule, key)).toThrow()
  })
  it('writes a reusable calendar series with zone rules, UTF-8 line folding and an optional private link', () => {
    const unicode = { ...schedule, title: '📅'.repeat(20) + ', notes; Q&A' }
    const url = weeklyLink(room, unicode, host.inviterSk)
    const { uid } = readWeeklyLink(url)
    const calendar = weeklyCalendar(unicode, uid, new Date('2026-03-01T12:00:00Z'))
    expect(calendar).toContain('BEGIN:VTIMEZONE\r\nTZID:Europe/London\r\n')
    expect(calendar).toContain('DTSTART;TZID=Europe/London:20260319T200000\r\nDURATION:PT60M\r\nRRULE:FREQ=WEEKLY')
    expect(calendar).toContain('DTSTAMP:20260301T120000Z')
    expect(calendar.replaceAll('\r\n ', '')).toContain('SUMMARY:' + '📅'.repeat(20) + '\\, notes\\; Q&A')
    expect(calendar).not.toContain('URL:')
    expect(calendar).not.toContain(room.hash.slice(1))
    const withLink = weeklyCalendar(unicode, uid, new Date(), url)
    expect(withLink.replaceAll('\r\n ', '')).toContain('URL:' + url.href)
    expect(withLink.split('\r\n').every(line => Buffer.byteLength(line) <= 75)).toBe(true)
  })
})
