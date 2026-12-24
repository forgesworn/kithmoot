import type { Event } from 'nostr-tools/pure'
import type { NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import { KINDS } from '../../src/kinds.js'
import type { RoomSession } from '../../src/session.js'
import type { RelayPoolClient, MonitoredSubscription } from '../../src/relay-pool.js'
import type { RtpPermission } from '../../src/realtime/rtp-readiness.js'

export function rtpRoster(room: RoomSession, call: string, local: string) {
  const rows: Omit<RtpPermission, 'roles'>[] = []
  for (const view of room.participants()) {
    if (view.call?.id !== call) continue
    for (const device of view.call.devices) {
      const sid = view.sids?.[device], join = view.callJoins?.[device]
      if (view.agent || !sid || !join || !view.devices.includes(device) || view.callProfiles?.[device] !== 2 ||
          !view.fleetwingDevices?.includes(device)) throw Error('Incompatible call join')
      rows.push({ device, participant: view.participant, sid, join })
    }
  }
  if (rows.length < 2 || rows.length > 32 || new Set(rows.map(m => m.device)).size !== rows.length ||
      !rows.some(m => m.device === room.device && m.join === local)) throw Error('Invalid call roster')
  return rows.sort((a, b) => a.device < b.device ? -1 : 1)
}

/** Everyone now in the call who could take part, and nobody else. Somebody on
 * an older app is left out rather than stopping the call for the others. */
export function rtpPresent(room: Pick<RoomSession, 'participants' | 'removed'>, call: string) {
  const rows: Omit<RtpPermission, 'roles'>[] = []
  for (const view of room.participants()) {
    if (view.call?.id !== call || view.agent || room.removed.has(view.participant)) continue
    for (const device of view.call.devices) {
      const sid = view.sids?.[device], join = view.callJoins?.[device]
      if (sid && join && view.devices.includes(device) && view.callProfiles?.[device] === 2 &&
          view.fleetwingDevices?.includes(device)) rows.push({ device, participant: view.participant, sid, join })
    }
  }
  return rows.sort((a, b) => a.device < b.device ? -1 : 1)
}

/** The keeper uses its admitted device socket in the room partition.
 * Its authority inbox for external join requests is a different partition.
 * Collect only ciphertext here. The keeper still has to authenticate each
 * declaration with collectRtpRequests and apply current room policy. */
export async function watchRtpRequests(room: RoomSession, node: NodeRoomRecord, relay: RelayPoolClient, signal: AbortSignal) {
  const call = room.call?.id, epoch = room.epoch, local = room.callJoin
  function snapshot() {
    signal.throwIfAborted()
    room.assertNodeRtpTrial(node, relay)
    if (!call || !local || relay.closed || room.call?.id !== call || room.callJoin !== local || room.epoch !== epoch)
      throw Error('Inactive keeper join')
    return rtpRoster(room, call, local)
  }
  const roster = snapshot()
  const expected = JSON.stringify(roster)
  const requests = new Map<string, Event>()
  let subscription: MonitoredSubscription | undefined, unwatch: (() => void) | undefined
  let closed = false, connected = false
  let fail: ((error: Error) => void) | undefined, deliver: (() => void) | undefined
  const timer = setTimeout(close, 20_000)
  function close() {
    if (closed) return
    closed = true
    clearTimeout(timer)
    signal.removeEventListener('abort', close)
    requests.clear()
    unwatch?.()
    subscription?.unsubscribe()
    fail?.(Error('Keeper request window closed'))
    fail = deliver = undefined
  }
  function live() {
    if (closed) return false
    try { if (JSON.stringify(snapshot()) === expected) return true } catch { /* Retire on any lost pin. */ }
    close()
    return false
  }
  try {
    signal.addEventListener('abort', close, { once: true })
    unwatch = room.onChange(live)
    await new Promise<void>((resolve, reject) => {
      fail = reject
      subscription = relay.subscribeMonitored([{ kinds: [KINDS.SIGNAL_WRAP], '#p': [node.authority] }], event => {
        if (!connected || !live() || requests.has(event.id)) return
        if (requests.size >= roster.length || event.kind !== KINDS.SIGNAL_WRAP ||
            event.content.length > 8192 || !event.tags.some(t => t[0] === 'p' && t[1] === node.authority)) return close()
        requests.set(event.id, structuredClone(event))
        if (requests.size === roster.length) deliver?.()
      }, {
        onRelay({ phase }) {
          if (phase === 'checking' && !connected) return
          if (phase !== 'complete' || !live()) return close()
          connected = true
          resolve()
        },
      })
      if (closed) subscription.unsubscribe()
    })
    fail = undefined
    if (!live()) throw Error('Invalid keeper room')
    return {
      roster: structuredClone(roster), close,
      async take() {
        if (!live() || deliver) throw Error('Unavailable request window')
        try {
          await new Promise<void>((resolve, reject) => {
            fail = reject
            deliver = resolve
            if (requests.size === roster.length) resolve()
          })
          if (!live()) throw Error('Stale request window')
          return Array.from(requests.values())
        } finally { close() }
      },
    }
  } catch (error) { close(); throw error }
}
