import { verifyMlsMove } from '../../src/room-mls-move.js'
import type { DeviceStore } from './device-store.js'

export const MOVE_PREFIX = 'kithmoot.mls-chat-move.v1.'
export const MOVED_CHAT = 'Chat has moved. Open the verified MLS conversation to write. Earlier messages stay here.'
type Reader = Pick<DeviceStore, 'get'>
type Reading = {
  session: string; name: string; destination?: string; phase: string; bindingExpiresAt: number
  updateRequired: boolean; compromisedHold: boolean
  members: { own: boolean; identity: string; pending: boolean; leafId?: string }[]
}
export type MoveTarget = { session: string; target: string; name: string; members: string[]; leaves: string[] }

/** Called with fresh, witnessed Admin2 reads. Never match a display name. */
export function moveTargets(groups: Reading[], persona: string, now: number): MoveTarget[] {
  return groups.flatMap(g => {
    if (!g.destination || g.phase !== 'Active' || !(g.bindingExpiresAt > now) || g.updateRequired || g.compromisedHold ||
      g.members.some(m => m.pending) || g.members.filter(m => m.own).length !== 1 || !g.members.some(m => m.own && m.identity === persona) ||
      groups.filter(o => o.destination === g.destination).length !== 1) return []
    return [{ session: g.session, target: g.destination, name: g.name,
      members: [...new Set(g.members.map(m => m.identity))].sort(), leaves: g.members.map(m => m.identity + '/' + m.leafId).sort() }]
  })
}

// Device-wide. Changing account, losing the witness, disabling Private
// groups or encountering an unreadable pin must never reopen the old lane.
export function legacyChatHeld(store: Reader, room: string): boolean {
  try { return store.get(MOVE_PREFIX + room) !== null } catch { return true }
}
export function storedMove(store: Reader, room: string, authority: string): string | undefined {
  try { return verifyMlsMove(room, authority, store.get(MOVE_PREFIX + room) ?? '') } catch { return }
}
export function applyMove(store: Pick<DeviceStore, 'get' | 'set'>, room: string, authority: string, code: string, target: string): void {
  if (!target || verifyMlsMove(room, authority, code) !== target) throw Error('The keeper code does not match this room and group.')
  if (legacyChatHeld(store, room)) {
    if (storedMove(store, room, authority) !== target) throw Error('A different or unreadable move is already saved. Sending stays paused.')
    return
  }
  store.set(MOVE_PREFIX + room, code)
  if (storedMove(store, room, authority) !== target) throw Error('This device could not save the move.')
}
