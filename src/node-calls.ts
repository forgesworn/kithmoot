/** The room's side of a group call that its own node forwards. The keeper
 * opens, renews and withdraws each approved audience. A member exchanges one
 * description, then chooses pages. The node checks every request against the
 * room's grants, and no other service is ever tried. */
import { schnorr } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2'
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils'
import type { NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import { CALL_ROUTES } from './call-routes.js'
import type { ParticipantIdentity } from './identity.js'
import { KithmootNodeError, nodeCallRequest, type NodeClientOptions } from './kithmoot-node.js'
import type { SourceBinding } from './realtime/adapter.js'

export interface NodeCallOptions extends NodeClientOptions {
  /** Give up at this point, however many attempts that took. */
  within?: number
  monotonic?: () => number
  sleep?: (ms: number) => Promise<void>
}
/** The node is not ready for this yet. Asking again changes nothing, because
 * it either did not begin or remembers what it answered. */
const AGAIN = new Set(['call-opening', 'call-busy', 'call-connecting', 'node-busy', 'node-reconciling', 'spry-budget', 'spry-unavailable', 'request-limit'])
/** No word from the node itself: a lost reply, or something in front of it. */
const unanswered = (error: unknown): boolean => error instanceof KithmootNodeError && error.reason === 'unavailable' && error.code === undefined
const again = (error: unknown): boolean => unanswered(error) || error instanceof KithmootNodeError && error.code !== undefined && AGAIN.has(error.code)
/** The keeper has to admit this device again before it can take part. */
export const mustRejoin = (error: unknown): boolean => error instanceof KithmootNodeError && error.code === 'call-rejoin'
/** This audience is over: withdrawn, replaced, expired, or the node restarted. */
export const callEnded = (error: unknown): boolean => error instanceof KithmootNodeError && error.code === 'call-not-open'

/** One attempt may not use up the time for the rest. The node goes on with an
 * offer whose asker has gone, and gives the same answer to the next. */
const ATTEMPT_MS = 4000
async function repeated(send: (timeoutMs: number) => Promise<Record<string, unknown>>, options: NodeCallOptions): Promise<Record<string, unknown>> {
  const monotonic = options.monotonic ?? (() => performance.now()), until = monotonic() + (options.within ?? 10_000)
  const sleep = options.sleep ?? (ms => new Promise<void>(resolve => {
    const done = () => { clearTimeout(timer); options.signal?.removeEventListener('abort', done); resolve() }
    const timer = setTimeout(done, ms)
    options.signal?.addEventListener('abort', done, { once: true })
  }))
  for (let wait = 150; ; wait = Math.min(1000, wait * 1.7)) {
    try { return await send(Math.max(1, Math.ceil(Math.min(ATTEMPT_MS, until - monotonic())))) } catch (error) {
      // Spread out members who were all told to ask again at once.
      const pause = wait * (.75 + Math.random() / 2)
      if (!again(error) || options.signal?.aborted || monotonic() + pause >= until) throw error
      await sleep(pause)
    }
  }
}
const invalid = (): never => { throw new KithmootNodeError(0, 'invalid') }
const KEY = /^[0-9a-f]{64}$/

/** The two keys that will forward this room's calls, before it has any. The
 * plan names one and the other is reserved at enrolment. Both must be signed
 * by the service key that the room's keeper already pinned. */
export async function nodeCallIdentity(node: NodeRoomRecord, asker: ParticipantIdentity, options: NodeCallOptions = {}): Promise<{ operator: string; relayDevice: string }> {
  const { v, operator, relayDevice, sig } = await repeated(timeoutMs => nodeCallRequest(node, CALL_ROUTES.identity, {}, asker, { ...options, timeoutMs }), options)
  if (v !== 1 || typeof operator !== 'string' || typeof relayDevice !== 'string' || typeof sig !== 'string' || !KEY.test(operator) || !KEY.test(relayDevice)
    || new Set([operator, relayDevice, node.serviceKey, node.authority]).size !== 4 || !/^[0-9a-f]{128}$/.test(sig)) return invalid()
  const message = JSON.stringify(['kithmoot-node-call-v1', node.origin, node.room, operator, relayDevice])
  let ok = false
  try { ok = schnorr.verify(hexToBytes(sig), sha256(utf8ToBytes(message)), hexToBytes(node.serviceKey)) } catch { /* not a signature */ }
  return ok ? { operator, relayDevice } : invalid()
}

export interface CallRoutes { digest: string; sources: readonly (readonly SourceBinding[])[]; lease: { digest: string; operator: string; expires: number } }

/** Keeper's instructions, one at a time and in order. The node refuses any
 * with a number no higher than the last, so `sequence` must keep rising when
 * this device restarts: remember the last one, or use the time in ms. */
export function nodeCallKeeper(node: NodeRoomRecord, authority: ParticipantIdentity, sequence: () => number, options: NodeCallOptions = {}) {
  if (authority.pubkey !== node.authority) throw Error('Only the room keeper can open a call')
  let tail: Promise<unknown> = Promise.resolve()
  function instruct(path: typeof CALL_ROUTES[keyof typeof CALL_ROUTES], value: Record<string, unknown>, done: string, own: NodeCallOptions): Promise<void> {
    const result = tail.then(async () => {
      // One number for one instruction, however often it has to be sent.
      const numbered = { ...value, sequence: sequence() }
      let sent = false
      const answer = await repeated(async timeoutMs => {
        try { return await nodeCallRequest(node, path, numbered, authority, { ...options, ...own, timeoutMs }) } catch (error) {
          // The node took it, and only its reply was lost.
          if (sent && error instanceof KithmootNodeError && (error.code === 'stale-call-instruction' || error.code === 'call-already-open')) return { [done]: true }
          sent ||= unanswered(error)
          throw error
        }
      }, { ...options, ...own })
      if (answer[done] !== true) invalid()
    })
    tail = result.catch(() => {})
    return result
  }
  return {
    /** Everybody the node would let into a call, and when that ends. */
    async members(own: NodeCallOptions = {}): Promise<ReadonlyMap<string, number>> {
      const { members } = await repeated(timeoutMs => nodeCallRequest(node, CALL_ROUTES.members, {}, authority, { ...options, ...own, timeoutMs }), { ...options, ...own })
      if (!Array.isArray(members) || members.length > 4096 || members.some(m => typeof m?.device !== 'string' || !KEY.test(m.device) || !Number.isSafeInteger(m.expires))) return invalid()
      return new Map(members.map(m => [m.device, m.expires]))
    },
    /** Before any member hears of the approval, so that nobody asks early. */
    open({ digest, sources, lease }: CallRoutes, devices: readonly string[], own: NodeCallOptions = {}): Promise<void> {
      if (devices.length !== sources.length || lease.digest !== digest) return Promise.reject(Error('Unmatched call routes'))
      return instruct(CALL_ROUTES.open, { digest, expires: lease.expires, devices, sources }, 'opened', own)
    },
    /** Before any member receives the later permit. */
    renew: (digest: string, expires: number, own: NodeCallOptions = {}): Promise<void> => instruct(CALL_ROUTES.renew, { digest, expires }, 'renewed', own),
    withdraw: (digest: string, own: NodeCallOptions = {}): Promise<void> => instruct(CALL_ROUTES.withdraw, { digest }, 'withdrawn', own),
  }
}

/** One device's place in one approved audience. */
export function nodeCallMember(node: NodeRoomRecord, device: ParticipantIdentity, place: { digest: string; label: string }, options: NodeCallOptions = {}) {
  const { digest, label } = place
  if (!KEY.test(digest) || !KEY.test(label)) throw Error('Missing call approval')
  return {
    /** The first description or a relay restart. Repeats exactly this offer
     * until the node answers. The answer is not trusted here: the caller
     * checks the forwarder's signature over both descriptions. */
    async offer(offer: string, own: NodeCallOptions = {}): Promise<{ answer: string; proof: string }> {
      const { answer, proof } = await repeated(timeoutMs => nodeCallRequest(node, CALL_ROUTES.offer, { digest, label, offer }, device, { ...options, ...own, timeoutMs }), { ...options, ...own })
      if (typeof answer !== 'string' || !answer || typeof proof !== 'string' || !/^[0-9a-f]{128}$/.test(proof)) return invalid()
      return { answer, proof }
    },
    async select(sequence: number, ids: readonly string[], own: NodeCallOptions = {}): Promise<void> {
      const { selected } = await repeated(timeoutMs => nodeCallRequest(node, CALL_ROUTES.select, { digest, label, sequence, ids }, device, { ...options, ...own, timeoutMs }), { ...options, ...own })
      if (selected !== true) throw new KithmootNodeError(409, 'refused', 'page-refused')
    },
  }
}
