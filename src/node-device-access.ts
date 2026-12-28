import { readNodeClosure, readNodeRoom, verifyNodeRoomGrant, type NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import type { Event } from 'nostr-tools/pure'
import type { ParticipantIdentity } from './identity.js'
import { GRANT_RENEW_WITHIN_SECONDS, GrantReceiver, parseGroupEvent, type GrantReceiverSnapshot, type ParsedGrant } from './group-grants.js'
import { KithmootNodeError, queryNodeAccess, type NodeClientOptions, type NodeDeviceAccess } from './kithmoot-node.js'

export interface NodeDeviceSnapshot { v: 1; descriptor: string; device: string; grants: GrantReceiverSnapshot; closure?: Event }
export interface NodeDeviceStore {
  load(): Promise<NodeDeviceSnapshot | undefined>
  /** Must commit atomically before resolving. A rejected save blocks access. */
  save(snapshot: NodeDeviceSnapshot): Promise<void>
}
export interface NodeDeviceAccessController {
  /** Suitable for both the room transport and the managed call factory. */
  allowed(): boolean
  /** Only a keeper may supply a renewal. The node must then confirm it. */
  refresh(renew?: (previous: Event) => Promise<boolean>): Promise<NodeDeviceAccess>
  /** Verified control-channel grants, resets and explicit keeper closures. */
  observe(event: unknown): Promise<boolean>
  close(): void
}

/** The admission is evidence of the original binding even after it expires.
 * Only the receiver's current, unrevoked grant can authorise a listener. */
export function restoreNodeGrants(node: NodeRoomRecord, device: string, initialGrant: Event,
  snapshot: NodeDeviceSnapshot | undefined, at: number) {
  const initial = parseGroupEvent(initialGrant)
  if (!initial.ok || initial.parsed.type !== 'grant'
    || !verifyNodeRoomGrant(initialGrant, node, device, Math.min(at, initial.parsed.expiration - 1))) throw new KithmootNodeError(0, 'invalid')
  if (snapshot !== undefined && (!snapshot || snapshot.v !== 1 || snapshot.descriptor !== node.event.id || snapshot.device !== device
    || !snapshot.grants || !Array.isArray(snapshot.grants.events) || snapshot.grants.events.length > 4608
    || !Array.isArray(snapshot.grants.acknowledged) || snapshot.grants.acknowledged.length > 4608)) throw new KithmootNodeError(0, 'invalid')
  const binding = { authority: node.authority, roomId: node.room, device }
  const receiver = snapshot ? GrantReceiver.restore(binding, snapshot.grants) : new GrantReceiver(binding)
  // A journal written by this controller contains only the receiver's
  // verified entries. Never renew from a partial or corrupt restoration.
  if (snapshot && !snapshot.closure && receiver.snapshot().events.length !== snapshot.grants.events.length
    && snapshot.grants.events.some(event => {
      const value = parseGroupEvent(event, { keepers: [node.authority], servers: [new URL(node.origin).hostname] })
      return !value.ok || value.parsed.roomId !== node.room
    })) throw new KithmootNodeError(0, 'invalid')
  if (snapshot?.closure !== undefined && !snapshot.closure) throw new KithmootNodeError(0, 'invalid')
  if (!snapshot?.closure) receiver.offer(structuredClone(initialGrant), at)
  return { initial: initial.parsed, receiver }
}

export function nodeGrantDue(grant: ParsedGrant, node: NodeRoomRecord, at: number): boolean {
  return grant.status === 'active' && grant.expiration <= at + GRANT_RENEW_WITHIN_SECONDS && grant.expiration < (node.endsAt ?? Infinity)
}

/** Restores signed ordering before making any request. An old server response
 * cannot revive a revoked grant or bypass a reset. Only a verified explicit
 * keeper closure invokes onClosure; a reset, expiry or HTTP refusal does not. */
export async function openNodeDeviceAccess(record: NodeRoomRecord, device: ParticipantIdentity, initialGrant: Event,
  store: NodeDeviceStore, options: NodeClientOptions & { onClosure?: (closure: Event) => Promise<void> | void } = {}): Promise<NodeDeviceAccessController> {
  const now = options.now ?? (() => Math.floor(Date.now() / 1000))
  const node = readNodeRoom(record.event, Math.min(now(), record.endsAt === undefined ? now() : record.endsAt - 1), record.authority)
  if (!node) throw new KithmootNodeError(0, 'invalid')
  const host = new URL(node.origin).hostname
  let snapshot: NodeDeviceSnapshot | undefined
  try { snapshot = await store.load() } catch { throw new KithmootNodeError(0, 'unavailable') }
  const { initial, receiver } = restoreNodeGrants(node, device.pubkey, initialGrant, snapshot, now())
  if (snapshot === undefined && initial.expiration <= now()) throw new KithmootNodeError(0, 'expired')
  let closure = snapshot?.closure, stopped = false, failed = false, access: NodeDeviceAccess | undefined
  let queue: Promise<unknown> = Promise.resolve()
  const controller = new AbortController()
  const live = () => !stopped && !failed && !closure && !options.signal?.aborted && (options.allowed?.() ?? true)
  const enqueue = <T>(run: () => Promise<T>): Promise<T> => {
    const task = queue.then(run); queue = task.catch(() => {}); return task
  }
  const save = async () => {
    try { await store.save(structuredClone({ v: 1, descriptor: node.event.id, device: device.pubkey, grants: receiver.snapshot(), ...(closure ? { closure } : {}) })) }
    catch { failed = true; access = undefined; throw new KithmootNodeError(0, 'unavailable') }
  }
  const allowed = () => live() && access?.state === 'active' && access.offer.expiresAt > now()
    && receiver.grantsFor(host, now()).some(g => g.event.id === (access as Extract<NodeDeviceAccess, { state: 'active' }>).grant.event.id)
  const keep = async (raw: unknown): Promise<boolean> => {
    if (stopped || failed || options.signal?.aborted || options.allowed?.() === false) throw new KithmootNodeError(403, 'refused')
    if (readNodeClosure(raw, node, now())) {
      closure = structuredClone(raw as Event); access = { state: 'closed', closure }
      await save(); await options.onClosure?.(closure); return true
    }
    const parsed = parseGroupEvent(raw, { keepers: [node.authority], servers: [host] })
    if (!parsed.ok || parsed.parsed.roomId !== node.room || closure) return false
    if (!receiver.offer(structuredClone(raw), now())) return false
    // The in-memory receiver blocks first; a failed save cannot leave a
    // connection using the grant which the just-read revocation ended.
    await save(); return true
  }
  if (closure) {
    if (!readNodeClosure(closure, node, Math.min(now(), closure.created_at + 30 * 86400 - 1))) throw new KithmootNodeError(0, 'invalid')
    access = { state: 'closed', closure }; await options.onClosure?.(closure)
  } else {
    // Restored terminal revocations remain in their own map even when an
    // admission answer supplies a later-looking active copy of that id.
    await save()
  }
  const refresh = async (renew?: (previous: Event) => Promise<boolean>): Promise<NodeDeviceAccess> => {
    if (closure) return { state: 'closed', closure }
    if (!live()) throw new KithmootNodeError(403, 'refused')
    if (node.endsAt !== undefined && node.endsAt <= now()) { access = { state: 'ended' }; return access }
    // Even an expired id may have a renewal waiting on the node. Its old
    // signed event is a query handle, never an authorisation to send.
    const grant = receiver.latestOwn(host) ?? initial
    let next: NodeDeviceAccess
    // The receiver drops expired grants after a week. The original id
    // remains a query handle for a later explicit closure proof, without
    // reviving access or retaining any expired TURN credential.
    try { next = await queryNodeAccess(node, grant.grantId, device, { ...options,
      allowed: live, signal: options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal }) }
    catch (error) {
      if (error instanceof KithmootNodeError && error.reason !== 'unavailable') access = undefined
      // The node collects expired grants. A bare refusal (including
      // cancellation) says nothing about expiry. A retained revocation or
      // reset still wins even after the node has collected its copy.
      if (live() && error instanceof KithmootNodeError && error.reason === 'refused' && error.status === 403 && error.code === 'access-required'
        && grant.expiration <= now() && grant.status === 'active' && !receiver.grantsFor(host, now()).length
        && verifyNodeRoomGrant(grant.event, node, device.pubkey, grant.expiration - 1)
        && !receiver.blocked(grant)) {
        if (renew && await renew(structuredClone(grant.event))) return refresh()
        throw new KithmootNodeError(error.status, 'expired', error.code)
      }
      throw error
    }
    if (!live()) throw new KithmootNodeError(403, 'refused')
    if (next.state === 'closed') { await keep(next.closure); return next }
    if (next.state === 'active' || next.state === 'removed') await keep(next.grant.event)
    else if (next.state === 'reset') await keep(next.reset.event)
    if (next.state === 'active' && !receiver.grantsFor(host, now()).some(g => g.event.id === next.grant.event.id)) {
      access = undefined; throw new KithmootNodeError(403, 'refused')
    }
    access = next
    if (next.state === 'active' && renew && nodeGrantDue(next.grant, node, now())) {
      try {
        if (await renew(structuredClone(next.grant.event))) return await refresh()
      } catch (error) {
        // The scheduled extension can wait for the next poll while this
        // very answer still authorises the device. Never mask a rejection,
        // a failed journal save or a lost connection after expiry.
        if (!(error instanceof KithmootNodeError) || error.reason !== 'unavailable' || !allowed()) throw error
      }
    }
    return next
  }
  return {
    allowed,
    observe: raw => enqueue(() => keep(raw)),
    refresh: renew => enqueue(() => refresh(renew)),
    close() { stopped = true; access = undefined; controller.abort() },
  }
}
