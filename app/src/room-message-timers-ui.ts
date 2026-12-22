/**
 * Browser/desktop UI helpers and verified persistence for owner-signed
 * disappearing-message timers (G31, G32).
 */

import {
  MESSAGE_TIMER_SECONDS,
  RoomMessageTimers,
  isRoomMessageTimer,
  verifyRoomMessageTimer,
  type MessageTimerSeconds,
  type RoomMessageTimer,
} from '../../src/room-message-timer.js'

const STORAGE_PREFIX = 'kithmoot.room-message-timers.v1.'
const MAX_STORED_RECORDS = 64

export const DISAPPEARING_HONEST_NOTE =
  'Best effort on relays and other people’s devices. Anyone here can still copy, save or screenshot a message before it expires.'

export const TIMER_OPTIONS: ReadonlyArray<{ seconds: MessageTimerSeconds; label: string }> = [
  { seconds: 0, label: 'Off' },
  { seconds: 300, label: '5 minutes' },
  { seconds: 3600, label: '1 hour' },
  { seconds: 86400, label: '1 day' },
  { seconds: 604800, label: '7 days' },
  { seconds: 2592000, label: '30 days' },
]

export function formatTimerDuration(seconds: MessageTimerSeconds): string {
  return TIMER_OPTIONS.find(option => option.seconds === seconds)?.label ?? 'Off'
}

export interface RoomTimerSummary {
  configured: boolean
  active: boolean
  conflict: boolean
  seconds: MessageTimerSeconds
  badge: string
  detail: string
}

export function describeRoomMessageTimer(timers: RoomMessageTimers | undefined): RoomTimerSummary {
  if (!timers) {
    return { configured: false, active: false, conflict: false, seconds: 0, badge: '', detail: 'Disappearing messages are off.' }
  }
  if (timers.hasConflict()) {
    return {
      configured: true,
      active: false,
      conflict: true,
      seconds: 0,
      badge: 'Disappearing timer conflict: sending paused until the room owner updates it.',
      detail: 'Two conflicting signed timer settings exist for the same second. Sending is paused until the room owner sets a newer timer.',
    }
  }
  const current = timers.current()
  if (!current || current.seconds === 0) {
    return { configured: !!current, active: false, conflict: false, seconds: 0, badge: '', detail: 'Disappearing messages are off.' }
  }
  const duration = formatTimerDuration(current.seconds)
  return {
    configured: true,
    active: true,
    conflict: false,
    seconds: current.seconds,
    badge: `Disappearing messages: ${duration}`,
    detail: `New messages and voice notes disappear after ${duration}. ${DISAPPEARING_HONEST_NOTE}`,
  }
}

export function loadRoomMessageTimers(
  store: Storage,
  roomId: string,
  authority: string,
  now: number,
): RoomMessageTimers | undefined {
  let raw: string | null = null
  try { raw = store.getItem(STORAGE_PREFIX + roomId.toLowerCase()) } catch { return undefined }
  if (!raw) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return undefined }
  if (!Array.isArray(parsed)) return undefined
  const verified: RoomMessageTimer[] = []
  for (const item of parsed) {
    if (isRoomMessageTimer(item) && verifyRoomMessageTimer(roomId, authority, item)) {
      verified.push(item)
    }
  }
  if (!verified.length) return undefined
  verified.sort((a, b) => a.version - b.version)
  const timers = new RoomMessageTimers(roomId, authority)
  let applied = false
  for (const record of verified) {
    if (timers.apply(record, now) || timers.hasConflict()) applied = true
  }
  return applied || timers.current() ? timers : undefined
}

export function saveRoomMessageTimers(store: Storage, roomId: string, timers: RoomMessageTimers): void {
  const records = timers.records().slice(-MAX_STORED_RECORDS)
  try {
    if (!records.length) store.removeItem(STORAGE_PREFIX + roomId.toLowerCase())
    else store.setItem(STORAGE_PREFIX + roomId.toLowerCase(), JSON.stringify(records))
  } catch { /* storage quota or private mode */ }
}

export function clearRoomMessageTimers(store: Storage, roomId: string): void {
  try { store.removeItem(STORAGE_PREFIX + roomId.toLowerCase()) } catch { /* ignore */ }
}

export function parseTimerSeconds(value: string): MessageTimerSeconds | undefined {
  const num = Number(value)
  return MESSAGE_TIMER_SECONDS.includes(num as MessageTimerSeconds) ? num as MessageTimerSeconds : undefined
}

/** Pause any playing voice-note or media previews inside the room on call entry or handover. */
export function pausePlayingVoiceNotes(root: Document | HTMLElement = document): void {
  for (const audio of root.querySelectorAll<HTMLAudioElement>('audio')) {
    if (!audio.paused) try { audio.pause() } catch { /* ignore */ }
  }
  for (const frame of root.querySelectorAll<HTMLIFrameElement>('iframe.attachmentPreviewFrame')) {
    try {
      frame.contentWindow?.postMessage({ type: 'kithmoot-pause-media' }, '*')
      const doc = frame.contentDocument
      if (doc) {
        for (const media of doc.querySelectorAll<HTMLMediaElement>('audio, video')) {
          if (!media.paused) media.pause()
        }
      }
    } catch { /* sandboxed cross-origin iframe */ }
  }
}
