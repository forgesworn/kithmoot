import { rtpMediaRoles, type RtpMediaRoles } from './forwarded-rtp-audio.js'
import type { Event } from 'nostr-tools/pure'
import { readNodeRoom, type NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import type { TrackRole } from '../../src/types.js'
import { readRtpPlan, rtpRoutingLabel, verifyRtpAnswer, type RtpPlan, type RtpPermit } from '../../src/realtime/rtp-admission.js'
import { relayOnly } from '../../src/realtime/rtp-layout.js'
import { matchesRtpLayout, rtpEndpointSlots } from './forwarded-rtp-layout.js'
import { openApprovedRtp, type RtpRoom } from './forwarded-rtp-room.js'
import type { OpenRtpKeys } from './forwarded-rtp-keys.js'

export { relayOnly }

export interface ApprovedRtpRoute {
  /** Supplied by the authenticated transport, never by the signed plan. */
  operator: string
  policy: 'relay'
  signal: AbortSignal
}

const clock = { now: () => Date.now(), monotonic: () => performance.now() }
const denied = (): never => { throw Error('RTP admission unavailable') }

/** One object for the entire local join, including temporary route loss.
 * An unchanged approval can be renewed without replacing media. All other
 * transitions require a higher serial, fresh keys and a fresh media owner. */
export class SignedRtpCall {
  readonly #node: NodeRoomRecord
  readonly #call: string
  readonly #join: string
  #serial = 0
  #seenEpoch?: number
  #references = new Map<string, Set<string>>()
  #retired?: ReadonlyMap<string, ReadonlySet<string>>
  #closed = false
  #changing = false
  #retire?: () => void

  constructor(private readonly room: RtpRoom, node: NodeRoomRecord, private readonly time = clock, private readonly openKeys?: OpenRtpKeys) {
    this.#node = readNodeRoom(structuredClone(node.event), Math.floor(time.now() / 1000), node.authority) ?? denied()
    if (room.roomId !== this.#node.room || node.room !== room.roomId) denied()
    this.#call = room.call?.id ?? denied()
    this.#join = room.callJoin ?? denied()
  }

  open(plan: RtpPlan, permit: RtpPermit, route: ApprovedRtpRoute) {
    if (this.#changing || this.#closed) return denied()
    this.#changing = true
    try {
      return this.#authorise(plan, permit, route)
    } finally { this.#changing = false }
  }

  #authorise(plan: RtpPlan, permit: RtpPermit, route: ApprovedRtpRoute) {
    const room = this.room, time = this.time
    const now = () => Math.floor(time.now() / 1000)
    const next = readRtpPlan(this.#node, plan, permit, now())
    if (next.call !== this.#call || next.serial <= this.#serial || next.epoch !== room.epoch) return denied()
    // Consume the newer, authentic decision before attempting setup. A
    // removal or unavailable replacement route cannot leave an old sender.
    this.#serial = next.serial
    this.#retire?.()
    // A continuing join can still show the previous speaker and screen
    // adverts. Keep those references out of the replacement playout
    // until the device advertises fresh ones. Same-epoch retries keep
    // their normal source references.
    if (next.epoch !== this.#seenEpoch) {
      this.#retired = this.#references
      this.#references = new Map()
      this.#seenEpoch = next.epoch
    }
    if (this.#closed || room.callJoin !== this.#join || route.signal.aborted) return denied()
    const slots = rtpEndpointSlots(next.ordered, room.device)
    const admission = new AbortController()
    // Elsewhere, such as in a worker, the keys keep their own deadline too.
    const keys = this.openKeys?.({ digest: next.digest, slots })
    let group: ReturnType<typeof openApprovedRtp>
    try { group = openApprovedRtp(room, { ...next, signal: admission.signal }, route, keys) } catch (error) { keys?.close(); throw error }
    if (keys) group.signal.addEventListener('abort', () => keys.close(), { once: true })
    const waiting = new Set<() => void>()
    const progress = () => { for (const check of [...waiting]) check() }
    group.signal.addEventListener('abort', progress, { once: true })
    keys?.watch(progress)
    const snapshot: RtpPlan = { ...next, nonce: plan.nonce }
    const label = rtpRoutingLabel(next.digest, room.device, this.#join)
    let authenticated = false
    let expires = next.expires
    let deadline = 0
    let timer: ReturnType<typeof setTimeout>
    const stop = () => admission.abort()
    this.#retire = stop
    if (keys?.signal.aborted) stop()
    else keys?.signal.addEventListener('abort', stop, { once: true })
    group.signal.addEventListener('abort', () => {
      clearTimeout(timer)
      if (this.#retire === stop) this.#retire = undefined
    }, { once: true })
    const valid = () => {
      if (!group.signal.aborted && time.now() < expires * 1000 && time.monotonic() < deadline &&
          !room.closed && !room.credentialLapsed && !room.awaitingEpoch && room.epoch === next.epoch &&
          room.call?.id === this.#call && room.callJoin === this.#join) return true
      stop()
      return false
    }
    const arm = () => {
      clearTimeout(timer)
      const remaining = Math.min(300_000, expires * 1000 - time.now())
      deadline = time.monotonic() + remaining
      if (!valid()) return denied()
      timer = setTimeout(stop, remaining)
    }
    arm()
    const mediaRoles = () => {
      if (!authenticated || !valid() || !group.verify()) return denied()
      try {
        const people = room.participants()
        const roles = rtpMediaRoles(room.device, next.call, next.members, people, this.#retired)
        // Only the current bounded roster is needed, never a history of
        // publications or private media keys.
        const references = new Map<string, Set<string>>()
        const admitted = new Set(next.members.map(m => m.device))
        for (const person of people) for (const { device, trackId } of person.tracks) {
          if (!admitted.has(device)) continue
          const refs = references.get(device) ?? new Set<string>()
          refs.add(trackId)
          references.set(device, refs)
        }
        this.#references = references
        return roles
      } catch (error) { stop(); throw error }
    }
    return {
      signal: group.signal, close: stop, generation: next.generation, serial: next.serial, members: next.members, slots,
      nodeId: this.#node.event.id, digest: next.digest, label,
      mediaRoles,
      /** Deliver the initial snapshot and changed decisions only. Retire
       * the listener with this generation even if its owner forgets. */
      watchMediaRoles(apply: (roles: RtpMediaRoles) => void) {
        let last: string | undefined
        const refresh = () => {
          if (group.signal.aborted) return
          try {
            const roles = mediaRoles()
            const key = JSON.stringify(roles)
            if (last === key) return
            last = key
            apply(roles)
          } catch { stop() }
        }
        if (group.signal.aborted) return denied()
        const off = room.onChange(refresh)
        group.signal.addEventListener('abort', off, { once: true })
        refresh()
        if (group.signal.aborted) return denied()
        return () => {
          off()
          group.signal.removeEventListener('abort', off)
        }
      },
      authenticate(offer: string, answer: string, proof: string, retired = 0) {
        if (!authenticated && valid() && group.verify() && relayOnly(offer) && relayOnly(answer) &&
            matchesRtpLayout(slots, offer, answer, retired) &&
            verifyRtpAnswer(next.operator, next.digest, label, offer, answer, proof)) {
          authenticated = true
          keys?.permit(deadline - time.monotonic(), expires * 1000)
          return true
        }
        stop()
        return false
      },
      verify: () => valid() && group.verify(),
      // Never rely on an envelope count. Only distinct approved senders
      // accepted by the current room contribute to readiness.
      grantedDigest: () => valid() && group.grantsReady() && (!keys || keys.ready()) ? next.digest : undefined,
      /** Once this device could send: its keys are published, and in use where
       * frames are sealed. Others are heard as each of their keys arrives, so
       * that one slow person does not keep everybody waiting. */
      sendable(): Promise<string> {
        return new Promise((resolve, reject) => {
          const check = () => {
            if (!group.signal.aborted && !(group.published() && (!keys || keys.ready(true)))) return
            waiting.delete(check)
            group.signal.aborted ? reject(Error('RTP admission withdrawn')) : resolve(next.digest)
          }
          waiting.add(check)
          check()
        })
      },
      heard: group.heard, grantsReady: group.grantsReady,
      /** Milliseconds until the approval ends, unless it is renewed. */
      remaining: () => Math.max(0, deadline - time.monotonic()),
      renew: (update: RtpPermit) => {
        if (!valid() || !group.verify()) return false
        const renewed = readRtpPlan(this.#node, snapshot, update, now())
        if (renewed.digest !== next.digest || renewed.expires <= expires || !valid()) return false
        expires = renewed.expires
        arm()
        if (authenticated) keys?.permit(deadline - time.monotonic(), expires * 1000)
        return true
      },
      publish(secret: Uint8Array) {
        if (!valid()) return denied()
        const events = group.publish(secret, expires)
        if (!valid()) return denied()
        progress()
        return events
      },
      /** For one of the others who has not had this device's keys. */
      publishAgain(device: string, secret: Uint8Array) {
        if (!valid()) return denied()
        return group.publishAgain(device, secret, expires)
      },
      receive(event: Event, secret: Uint8Array) {
        if (!valid() || !group.receive(event, secret) || !valid()) return false
        progress()
        return true
      },
      transform(sender: string, role: TrackRole) {
        if (!valid()) return denied()
        const convert = group.transform(sender, role)
        return (frame: ArrayBuffer) => authenticated && valid() ? convert(frame) : denied()
      },
    }
  }

  close() {
    this.#closed = true
    this.#retire?.()
    this.#references.clear()
    this.#retired = undefined
  }
}
