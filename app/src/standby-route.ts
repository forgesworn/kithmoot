import type { StatLike } from '../../src/uplink.js'

function valid(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

// Some engines omit the consent counters. Leave those calls to the
// browser's connection state events, as well as calls without BUNDLE.
function reading(stats: readonly StatLike[]) {
  const transports = stats.filter(r => r.type === 'transport' && r.selectedCandidatePairId)
  if (transports.length !== 1) return
  const pair = stats.find(r => r.type === 'candidate-pair' && r.id === transports[0]!.selectedCandidatePairId)
  if (pair?.nominated !== true || typeof pair.id !== 'string' || typeof pair.localCandidateId !== 'string') return
  const local = stats.find(r => r.type === 'local-candidate' && r.id === pair.localCandidateId)
  if (local?.candidateType !== 'relay') return
  const { timestamp, lastPacketReceivedTimestamp, consentRequestsSent, responsesReceived, requestsReceived, bytesReceived } = pair
  if (!valid(timestamp) || !valid(lastPacketReceivedTimestamp) || lastPacketReceivedTimestamp > timestamp ||
      !valid(consentRequestsSent) || !valid(responsesReceived) || !valid(requestsReceived) || !valid(bytesReceived) ||
      !responsesReceived || !bytesReceived) return
  return { id: pair.id, state: pair.state, timestamp, lastPacketReceivedTimestamp, consentRequestsSent, responsesReceived, requestsReceived, bytesReceived }
}

/** Reuse the two-second call assist poll, and request fast re-checks only
 * while a watched relay pair looks stalled. A silent microphone or frozen
 * picture alone says nothing about reachability. Wait for unanswered ICE
 * consent checks on an established, stalled relay pair. */
export class StandbyRoute {
  readonly #routes = new WeakMap<RTCPeerConnection, {
    switchRoute: () => void
    settled: () => void
    before?: ReturnType<typeof reading>
    anchor?: ReturnType<typeof reading>
    stalledSamples: number
    switching?: string
  }>()

  watch(pc: RTCPeerConnection, switchRoute: () => void, settled: () => void) {
    this.#routes.set(pc, { switchRoute, settled, stalledSamples: 0 })
  }

  // Native recovery can win the race. Only an early restart needs
  // confirmation when the browser stays connected throughout.
  restarting(pc: RTCPeerConnection) {
    if (!this.#routes.get(pc)?.switching) this.#routes.delete(pc)
  }

  /** Returns true while this connection looks stalled and warrants a short
   * follow-up poll so failover need not wait a full two-second tick. */
  update(pc: RTCPeerConnection, stats: readonly StatLike[]): boolean {
    const route = this.#routes.get(pc)
    if (!route) return false
    const previous = route.before
    const next = pc.signalingState === 'stable' ? reading(stats) : undefined
    route.before = next
    if (!next) {
      route.anchor = undefined
      route.stalledSamples = 0
      return false
    }
    if (route.switching) {
      route.anchor = undefined
      route.stalledSamples = 0
      if (next.state === 'succeeded' && next.id !== route.switching && pc.connectionState === 'connected') {
        this.#routes.delete(pc)
        route.settled()
      }
      return false
    }
    const connected = pc.connectionState === 'connected' || pc.connectionState === 'disconnected'
    const unchanged = !!previous && previous.id === next.id &&
      next.lastPacketReceivedTimestamp === previous.lastPacketReceivedTimestamp &&
      next.bytesReceived === previous.bytesReceived &&
      next.responsesReceived === previous.responsesReceived &&
      next.requestsReceived === previous.requestsReceived
    const step = previous ? next.timestamp - previous.timestamp : -1
    if (!unchanged || step <= 0 || step > 3000 || !connected) {
      route.anchor = undefined
      route.stalledSamples = 0
      return false
    }
    const silence = next.timestamp - next.lastPacketReceivedTimestamp
    const suspect = next.state === 'in-progress' || silence >= 1000 || next.consentRequestsSent > previous.consentRequestsSent
    if (!suspect) {
      route.anchor = undefined
      route.stalledSamples = 0
      return false
    }
    if (!route.anchor) {
      route.anchor = previous
      route.stalledSamples = 1
    } else {
      route.stalledSamples++
    }
    const anchor = route.anchor
    const elapsed = next.timestamp - anchor.timestamp
    const unanswered = next.consentRequestsSent - anchor.consentRequestsSent
    const singleJumpSwitch = next.state === 'in-progress' && step >= 1500 && step <= 3000 &&
      silence >= 2500 && next.consentRequestsSent >= previous.consentRequestsSent + 4
    const confirmedStallSwitch = next.state === 'in-progress' && route.stalledSamples >= 2 &&
      elapsed >= 800 && elapsed <= 5000 && silence >= 1950 && unanswered >= 3
    if (singleJumpSwitch || confirmedStallSwitch) {
      route.switching = next.id
      route.anchor = undefined
      route.stalledSamples = 0
      route.switchRoute()
      return false
    }
    return true
  }
}
