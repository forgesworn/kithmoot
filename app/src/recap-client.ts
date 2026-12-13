import type { Event } from 'nostr-tools/pure'
import { localIdentity } from '../../src/identity.js'
import { KithmootNodeError, manageNodeRecap, nodeSupportsRecap, postNodeRecap } from '../../src/kithmoot-node.js'
import { createTrustCircle } from 'nostr-veil/proof'
import {
  createRecapProposal, proposalMembers, readRecapProposal, recapBinding, recapTicket, RECAP_MEMBERS,
  RECAP_SECONDS, sealRecapOffer, verifyRecapProof, type RecapContext,
} from '../../src/veil-recap.js'
import { readEnrolmentKey, readNodeVeilRoster } from './node-veil-admission.js'
import type { BrowserNodeRoom } from './node-rooms.js'

export interface RecapView {
  id: string
  expires: number
  phase: 'open' | 'check-roster' | 'verified'
  /** A pending local submission reconciled against the verified proof. */
  included?: boolean
}
export interface RecapClient {
  host: boolean
  nodeHost: string
  needsRoster: boolean
  checkRoster(id: string, text: string): RecapView
  current(): boolean
  now(): number
  view(signal: AbortSignal): Promise<RecapView | 'unsupported' | 'too-late' | null>
  open(signal: AbortSignal): Promise<RecapView>
  renew(id: string, signal: AbortSignal): Promise<void>
  close(id: string): Promise<void>
  offer(id: string, rosterText: string, key: File, signal: AbortSignal): Promise<void>
  retry(id: string, signal: AbortSignal): Promise<void>
  canRetry(id: string): boolean
  clear(): void
  compose(): void
}

interface Options {
  call: string
  epoch: number
  epochSecret: Uint8Array
  now(): number
  current(): boolean
  compose(): void
  fetcher?: typeof fetch
}

export function recapClient(held: BrowserNodeRoom, options: Options): RecapClient {
  const { node, veil, authoritySk, admittedCircle } = held
  const { now, fetcher } = options
  const ticket = recapTicket(options.epochSecret, options.call, options.epoch)
  const common = { room: node.room, authority: node.authority, serviceKey: node.serviceKey, binding: recapBinding(ticket) }
  const host = !!authoritySk && veil?.members.length === RECAP_MEMBERS
  const needsRoster = !host && !admittedCircle
  const current = () => options.current() && held.phase === 'active' && !!node.endsAt && now() < node.endsAt
  let request: Event | undefined
  let pending: { envelope: string; keyImage: string } | undefined
  let compared = false
  let phase: RecapView['phase'] = 'open'
  function clear() { request = undefined; pending = undefined; compared = false; phase = 'open' }
  function check(signal: AbortSignal) {
    if (signal.aborted || !current()) throw Error('This call has ended.')
  }
  async function supported(signal: AbortSignal) {
    const enabled = await nodeSupportsRecap(node, { fetcher, signal, now })
    check(signal)
    if (!enabled) clear()
    return enabled
  }
  function active(id: string) {
    return current() && request?.id === id && now() >= request.created_at && now() < request.created_at + RECAP_SECONDS
  }
  function show(event: Event, hasProof: boolean): RecapView {
    if (request?.id !== event.id) clear()
    request = event
    phase = !hasProof ? 'open' : needsRoster && !compared ? 'check-roster' : 'verified'
    return { id: event.id, expires: event.created_at + RECAP_SECONDS, phase }
  }
  async function manage(command: Parameters<typeof manageNodeRecap>[2], signal?: AbortSignal) {
    if (!authoritySk || !host) throw Error('Only the room keeper can manage a recap.')
    const closing = command.action === 'close'
    const value = await manageNodeRecap(node, localIdentity(authoritySk), command,
      { fetcher, signal, now, allowed: closing ? undefined : current })
    if (value.id !== (command.action === 'open' ? command.proposal.id : command.id)) throw Error('Unexpected recap response.')
  }
  async function retry(id: string, signal: AbortSignal) {
    check(signal)
    const saved = pending
    if (!saved || !active(id) || !await supported(signal) || !active(id) || pending !== saved) throw Error('This request is closed.')
    const answer = await postNodeRecap(node, ticket, { id, envelope: saved.envelope }, { fetcher, now, signal, allowed: current })
    check(signal)
    if (answer.accepted !== true || answer.keyImage !== saved.keyImage || !active(id)) throw Error('Unconfirmed request.')
    pending = undefined
  }
  return {
    host, nodeHost: new URL(node.origin).host, needsRoster, current, now, clear, retry,
    checkRoster(id, text) {
      // The proof already checked out against the keeper's signed list.
      // Require the same eight keys in the guest's own copy before saying so.
      if (!request || !active(id) || phase !== 'check-roster') throw Error('No result to check.')
      const { members } = readNodeVeilRoster(text, node)
      readRecapProposal(request, { ...common, members }, now())
      compared = true
      return show(request, true)
    },
    canRetry: id => !!pending && active(id),
    compose() { if (host && current()) options.compose() },
    async view(signal) {
      check(signal)
      if (!await supported(signal)) return 'unsupported'
      let data
      try { data = await postNodeRecap(node, ticket, undefined, { fetcher, signal, now, allowed: current }) }
      catch (error) {
        check(signal)
        if (error instanceof KithmootNodeError && error.status === 404) {
          // Only the recap endpoint's own refusal means there is no round.
          // A generic 404 must never confirm a pending close or enable Open.
          if (error.code !== 'recap-not-found') return 'unsupported'
          clear()
          if (host && now() + RECAP_SECONDS > node.endsAt!) return 'too-late'
          return null
        }
        throw error
      }
      check(signal)
      const context: RecapContext = { ...common, members: veil?.members ?? proposalMembers(data.proposal) }
      const proposal = readRecapProposal(data.proposal, context, now())
      if (admittedCircle && createTrustCircle(context.members).circleId !== admittedCircle.id) {
        clear()
        throw Error('The request does not match the roster used to join.')
      }
      if (proposal.created_at + RECAP_SECONDS > node.endsAt!) throw Error('Request outlasts the room.')
      if (data.proof !== undefined && !verifyRecapProof(data.proof, proposal, context, now())) throw Error('Invalid recap proof.')
      const view = show(proposal, data.proof !== undefined)
      if (view.phase === 'verified' && pending) {
        // The third reply can get lost after the node has frozen the proof.
        // Check locally, without sending a receipt lookup or another offer.
        const image = pending.keyImage
        view.included = (data.proof as Event).tags.some(([tag, , value]) => tag === 'veil-sig' && value === image)
        pending = undefined
      }
      return view
    },
    async open(signal) {
      check(signal)
      if (!host || !authoritySk || !veil || !await supported(signal) || now() + RECAP_SECONDS > node.endsAt!) throw Error('Cannot open a recap here.')
      const proposal = createRecapProposal({ ...common, members: veil.members }, authoritySk, now())
      try {
        await manage({ action: 'open', proposal }, signal)
        check(signal)
      } catch (error) {
        // A cancelled browser request can already have reached the node.
        // Closing this particular proposal also covers a delayed open.
        if (signal.aborted || !current()) await manage({ action: 'close', id: proposal.id }).catch(() => {})
        throw error
      }
      return show(proposal, false)
    },
    async renew(id, signal) {
      check(signal)
      if (!active(id)) throw Error('This request is closed.')
      await manage({ action: 'renew', id }, signal)
    },
    async close(id) {
      await manage({ action: 'close', id })
      clear()
    },
    async offer(id, rosterText, file, signal) {
      check(signal)
      if (!request || !active(id) || phase !== 'open' || file.size > 256) throw Error('Check the request and your enrolment key.')
      const members = host ? veil!.members : admittedCircle ? proposalMembers(request) : readNodeVeilRoster(rosterText, node).members
      const text = await file.text()
      check(signal)
      if (!active(id) || phase !== 'open') throw Error('This request is closed.')
      const key = readEnrolmentKey(text)
      try {
        pending = sealRecapOffer(request, { ...common, members }, key, now())
        // Sealing checked the supplied roster against this exact proposal.
        compared = true
      }
      finally { key.fill(0) }
      await retry(id, signal)
    },
  }
}
