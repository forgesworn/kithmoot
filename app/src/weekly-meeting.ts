import { Temporal } from '@js-temporal/polyfill'
import { schnorr } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils'
import { invitationAuthority, parseRoomLink, sanitiseDisplayName } from '@forgesworn/fold-kit'
import { parseNodeRoomLink } from '@forgesworn/fold-kit/node-room'
import { tzlib_get_ical_block } from 'timezones-ical-library'

export interface WeeklySchedule {
  title: string
  first: string // Host's YYYY-MM-DDTHH:mm, at the same wall time every week.
  zone: string
  minutes: number
}

function startOf(local: Temporal.PlainDateTime, zone: string): number | undefined {
  // RFC 5545 picks the earlier of two repeated times and skips missing occurrences.
  const zoned = local.toZonedDateTime(zone, { disambiguation: 'earlier' })
  return zoned.toPlainDateTime().equals(local) ? zoned.epochMilliseconds : undefined
}

function validate(schedule: WeeklySchedule): void {
  if (!schedule.title || sanitiseDisplayName(schedule.title) !== schedule.title) throw Error('Enter a short meeting name.')
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(schedule.first)) throw Error('Choose a start date and time.')
  const first = Temporal.PlainDateTime.from(schedule.first)
  if (!/^[A-Za-z][A-Za-z0-9_+/\-]{0,79}$/.test(schedule.zone) || !tzlib_get_ical_block(schedule.zone)) throw Error('Choose a time zone.')
  if (startOf(first, schedule.zone) === undefined) throw Error('That local time is skipped when the clocks change. Choose another time.')
  if (!Number.isInteger(schedule.minutes) || schedule.minutes < 1 || schedule.minutes > 1440) throw Error('Choose a duration between 1 minute and 24 hours.')
}

export function upcomingSession(schedule: WeeklySchedule, now: number): number {
  const first = Temporal.PlainDateTime.from(schedule.first)
  const today = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(schedule.zone).toPlainDate()
  const days = first.toPlainDate().until(today).days
  // Start one occurrence back so a session spanning midnight stays on screen.
  let local = first.add({ weeks: Math.max(0, Math.floor(days / 7) - 1) })
  for (;;) {
    const start = startOf(local, schedule.zone)
    if (start !== undefined && start + schedule.minutes * 60_000 > now) return start
    local = local.add({ weeks: 1 })
  }
}

function digest(schedule: WeeklySchedule, fragment: string): Uint8Array {
  const { title, first, zone, minutes } = schedule
  return sha256(new TextEncoder().encode(JSON.stringify(['kithmoot/weekly-meeting/v1', fragment, title, first, zone, minutes])))
}

function hostOf(room: URL): string {
  const node = parseNodeRoomLink(room.href, Math.floor(Date.now() / 1000))
  if (node && node.endsAt === undefined) return node.authority
  const link = parseRoomLink(room.href)
  if (!link.invitation || link.pairingCode || link.policy?.members?.length) throw Error('Use a group invitation to schedule a meeting.')
  return invitationAuthority(link.invitation)
}

export function weeklyLink(room: URL, schedule: WeeklySchedule, hostKey: Uint8Array): URL {
  validate(schedule)
  if (bytesToHex(schnorr.getPublicKey(hostKey)) !== hostOf(room)) throw Error('Only the room host can schedule this meeting.')
  const here = new URL('../n/weekly.html', room)
  const invite = room.hash.slice(1)
  const signature = bytesToHex(schnorr.sign(digest(schedule, invite), hostKey))
  here.hash = new URLSearchParams({ title: schedule.title, first: schedule.first, zone: schedule.zone, minutes: String(schedule.minutes), invite, sig: signature }).toString()
  return here
}

export function readWeeklyLink(here: URL): { schedule: WeeklySchedule; room: URL; uid: string } {
  if (here.hash.length > 20_000) throw Error('Invalid weekly invitation')
  const fields = new URLSearchParams(here.hash.slice(1))
  const invite = fields.get('invite') ?? ''
  if (!/^[A-Za-z0-9_-]{1,16384}$/.test(invite)) throw Error('Invalid room invitation')
  const schedule = { title: fields.get('title') ?? '', first: fields.get('first') ?? '', zone: fields.get('zone') ?? '', minutes: Number(fields.get('minutes')) }
  validate(schedule)
  // Rebuild only the ordinary door on this host. The fragment cannot choose a destination.
  const room = new URL('../j/', here)
  room.hash = invite
  const hash = digest(schedule, invite)
  const sig = fields.get('sig') ?? ''
  if (!/^[0-9a-f]{128}$/.test(sig) || !schnorr.verify(hexToBytes(sig), hash, hexToBytes(hostOf(room)))) throw Error('Invalid weekly invitation signature')
  return { room, schedule, uid: bytesToHex(hash) + '@kithmoot' }
}

// A folded content line is at most 75 octets, including a continuation space.
function fold(line: string): string {
  const encoder = new TextEncoder()
  let result = '', length = 0
  for (const char of line) {
    const bytes = encoder.encode(char).length
    if (length + bytes > 75) { result += '\r\n '; length = 1 }
    result += char
    length += bytes
  }
  return result
}

export function weeklyCalendar(schedule: WeeklySchedule, uid: string, now: Date, returnLink?: URL): string {
  const block = tzlib_get_ical_block(schedule.zone)
  if (!Array.isArray(block)) throw Error('Calendar time zone unavailable')
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//KithMoot//Weekly meeting//EN', ...block[0].split('\r\n'),
    'BEGIN:VEVENT', 'UID:' + uid, 'DTSTAMP:' + stamp,
    'DTSTART;' + block[1] + ':' + schedule.first.replace(/[-:]/g, '') + '00',
    'DURATION:PT' + schedule.minutes + 'M', 'RRULE:FREQ=WEEKLY',
    'SUMMARY:' + schedule.title.replace(/[\\;,]/g, '\\$&'),
    ...(returnLink ? ['URL:' + returnLink.href] : []),
    'END:VEVENT', 'END:VCALENDAR'].map(fold).join('\r\n') + '\r\n'
}
