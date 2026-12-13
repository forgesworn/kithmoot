import type { Event } from 'nostr-tools/pure'
import { localIdentity } from '../../src/identity.js'
import { KithmootNodeError, manageNodeRecap, nodeSupportsRecap, postNodeRecap } from '../../src/kithmoot-node.js'
import { createTrustCircle } from 'nostr-veil/proof'
import { pollObject } from '../../src/veil-room-poll.js'
import {
  collective, recap, requestActions, requestBinding, RECAP_MEMBERS, RECAP_SECONDS, type RequestAction, type RequestContext,
} from '../../src/veil-requests.js'
import { readEnrolmentKey, readNodeVeilRoster } from './node-veil-admission.js'
import type { BrowserNodeRoom } from './node-rooms.js'

export interface RecapView {
  id: string
  expires: number
  phase: 'choose' | 'open' | 'check-roster' | 'verified'
  received?: boolean
  /** A local submission reconciled against the verified proof. */
  included?: boolean
  choice?: RequestAction
  ready?: RequestAction[]
  handled?: RequestAction[]
}
export interface RecapClient {
  choose(id: string, action: RequestAction): RecapView
  handle(id: string, action: RequestAction, signal: AbortSignal): Promise<void>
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
  compose(choice?: RequestAction): void
  collective?: boolean
}

interface Options {
  call: string
  epoch: number
  epochSecret: Uint8Array
  now(): number
  current(): boolean
  compose(choice?: RequestAction): void
  collective?: boolean
  fetcher?: typeof fetch
}

export function recapClient(held: BrowserNodeRoom, options: Options): RecapClient {
  const { node, veil, authoritySk, admittedCircle } = held
  const { now, fetcher } = options
  const multiple = options.collective === true
  const protocol = multiple ? collective : recap
  const ticket = protocol.ticket(options.epochSecret, options.call, options.epoch)
  const common = { room: node.room, authority: node.authority, serviceKey: node.serviceKey, binding: requestBinding(ticket) }
  const host = !!authoritySk && veil?.members.length === RECAP_MEMBERS
  const needsRoster = !host && !admittedCircle
  const current = () => options.current() && held.phase === 'active' && !!node.endsAt && now() < node.endsAt
  let request: Event | undefined
  const initialChoice: RequestAction | undefined = multiple ? undefined : 'recap'
  let choice: RequestAction | undefined = initialChoice
  const pending = new Map<RequestAction, { envelope: string; keyImage: string }>()
  const receipts = new Map<RequestAction, string>()
  type Result = { proof: Event; handled: boolean }
  let results = new Map<RequestAction, Result>()
  let compared = false
  let phase: RecapView['phase'] = 'open'
  function clear() {
    request = undefined
    pending.clear()
    receipts.clear()
    results.clear()
    choice = initialChoice
    compared = false
    phase = 'open'
  }
  function check(signal: AbortSignal) {
    if (signal.aborted || !current()) throw Error('This call has ended.')
  }
  async function supported(signal: AbortSignal) {
    const enabled = await nodeSupportsRecap(node, { fetcher, signal, now }, multiple)
    check(signal)
    if (!enabled) clear()
    return enabled
  }
  function active(id: string) {
    return current() && request?.id === id && now() >= request.created_at && now() < request.created_at + RECAP_SECONDS
  }
  function show(event: Event): RecapView {
    const trusted = !needsRoster || compared
    phase = !choice ? 'choose' : !results.has(choice) ? 'open' : trusted ? 'verified' : 'check-roster'
    const view: RecapView = { id: event.id, expires: event.created_at + RECAP_SECONDS, phase }
    if (multiple) {
      view.choice = choice
      view.ready = []
      view.handled = []
      if (trusted) for (const [action, result] of results) {
        if (result.handled) view.handled.push(action)
        else view.ready.push(action)
      }
    }
    if (!choice) return view
    const image = receipts.get(choice), result = results.get(choice)
    if (image && result && trusted) {
      view.included = result.proof.tags.some(([tag, , value]) => tag === 'veil-sig' && value === image)
    } else if (image && multiple) view.received = true
    return view
  }
  function observe(event: Event, verified: Map<RequestAction, Result>) {
    if (request?.id !== event.id) clear()
    request = event
    results = verified
    for (const action of results.keys()) {
      const saved = pending.get(action)
      if (!saved) continue
      // Reconcile lost replies locally, including for a choice no longer selected.
      receipts.set(action, saved.keyImage)
      pending.delete(action)
    }
    return show(event)
  }
  function readResults(data: Record<string, unknown>, event: Event, context: RequestContext) {
    const verified = new Map<RequestAction, Result>()
    const previous = request?.id === event.id ? results : undefined
    function add(action: RequestAction, raw: unknown, handled: boolean) {
      const prior = previous?.get(action)
      if (prior) {
        // A frozen proof never changes. Reuse its verification only for
        // identical bytes in the same re-authenticated, unexpired window.
        if (JSON.stringify(prior.proof) !== JSON.stringify(raw) || prior.proof.created_at > now() || prior.handled && !handled)
          throw Error('The result has changed.')
      } else if (!protocol.verify(raw, event, context, now(), action)) throw Error('Invalid request proof.')
      verified.set(action, { proof: raw as Event, handled })
    }
    if (multiple) {
      if (!pollObject(data, ['proposal', 'results']) || !pollObject(data.results, requestActions.map(item => item.id)))
        throw Error('Invalid request results.')
      for (const { id } of requestActions) {
        if (!Object.hasOwn(data.results, id)) continue
        const result = data.results[id]
        if (!pollObject(result, ['proof', 'handled']) || typeof result.handled !== 'boolean') throw Error('Invalid request result.')
        add(id, result.proof, result.handled)
      }
    } else if (data.proof !== undefined) add('recap', data.proof, false)
    if (previous) for (const id of previous.keys()) if (!verified.has(id)) throw Error('A result is missing.')
    return verified
  }
  async function manage(command: Parameters<typeof manageNodeRecap>[2], signal?: AbortSignal) {
    if (!authoritySk || !host) throw Error('Only the room keeper can manage requests.')
    const closing = command.action === 'close'
    const value = await manageNodeRecap(node, localIdentity(authoritySk), command,
      { fetcher, signal, now, allowed: closing ? undefined : current })
    if (value.id !== (command.action === 'open' ? command.proposal.id : command.id)) throw Error('Unexpected request response.')
  }
  async function retry(id: string, signal: AbortSignal) {
    check(signal)
    if (!choice) throw Error('Choose a request first.')
    const action = choice, saved = pending.get(action)
    if (!saved || !active(id) || !await supported(signal) || !active(id) || choice !== action || pending.get(action) !== saved) throw Error('This request is closed.')
    const answer = await postNodeRecap(node, ticket, { id: protocol.subject(request!, action), envelope: saved.envelope }, { fetcher, now, signal, allowed: current })
    check(signal)
    if (answer.accepted !== true || answer.keyImage !== saved.keyImage || !active(id) || choice !== action) throw Error('Unconfirmed request.')
    pending.delete(action)
    receipts.set(action, saved.keyImage)
  }
  return {
    collective: multiple,
    choose(id, action) {
      if (!multiple || !request || !active(id) || !requestActions.some(item => item.id === action)) throw Error('Unknown request.')
      choice = action
      return show(request)
    },
    async handle(id, action, signal) {
      check(signal)
      const completed = () => multiple && host && active(id) && choice === action && phase === 'verified' && results.get(action)?.handled === false
      if (!completed() || !await supported(signal) || !completed()) throw Error('This request is unavailable.')
      await manage({ action: 'handle', id: protocol.subject(request!, action) }, signal)
      check(signal)
      if (!completed()) throw Error('This request has changed.')
      results.get(action)!.handled = true
    },
    host, nodeHost: new URL(node.origin).host, needsRoster, current, now, clear, retry,
    checkRoster(id, text) {
      // The proof already checked out against the keeper's signed list.
      // Require the same eight keys in the guest's own copy before saying so.
      if (!request || !active(id) || phase !== 'check-roster') throw Error('No result to check.')
      const { members } = readNodeVeilRoster(text, node)
      protocol.read(request, { ...common, members }, now())
      compared = true
      return show(request)
    },
    canRetry: id => !!choice && pending.has(choice) && active(id),
    compose(action) { if (host && current()) options.compose(action) },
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
      const context: RequestContext = { ...common, members: veil?.members ?? protocol.proposalMembers(data.proposal) }
      const proposal = protocol.read(data.proposal, context, now())
      if (admittedCircle && createTrustCircle(context.members).circleId !== admittedCircle.id) {
        clear()
        throw Error('The request does not match the roster used to join.')
      }
      if (proposal.created_at + RECAP_SECONDS > node.endsAt!) throw Error('Request outlasts the room.')
      return observe(proposal, readResults(data, proposal, context))
    },
    async open(signal) {
      check(signal)
      if (!host || !authoritySk || !veil || !await supported(signal) || now() + RECAP_SECONDS > node.endsAt!) throw Error('Cannot open requests here.')
      const proposal = protocol.create({ ...common, members: veil.members }, authoritySk, now())
      try {
        await manage({ action: 'open', proposal }, signal)
        check(signal)
      } catch (error) {
        // A cancelled browser request can already have reached the node.
        // Closing this particular proposal also covers a delayed open.
        if (signal.aborted || !current()) await manage({ action: 'close', id: proposal.id }).catch(() => {})
        throw error
      }
      return observe(proposal, new Map())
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
      if (!request || !choice || !active(id) || phase !== 'open' || file.size > 256) throw Error('Check the request and your enrolment key.')
      const members = host ? veil!.members : admittedCircle ? protocol.proposalMembers(request) : readNodeVeilRoster(rosterText, node).members
      const action = choice
      const text = await file.text()
      check(signal)
      if (!active(id) || phase !== 'open' || action !== choice) throw Error('This request is closed.')
      const key = readEnrolmentKey(text)
      try {
        pending.set(choice, protocol.seal(request, { ...common, members }, key, now(), choice))
        // Sealing checked the supplied roster against this exact proposal.
        compared = true
      }
      finally { key.fill(0) }
      await retry(id, signal)
    },
  }
}
