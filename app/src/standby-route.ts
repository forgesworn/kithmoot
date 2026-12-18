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

/** Reuse the two-second call assist poll. A silent microphone or frozen
 * picture alone says nothing about reachability. Wait for a burst of
 * unanswered ICE consent checks on an established, stalled relay pair. */
export class StandbyRoute {
  readonly #routes = new WeakMap<RTCPeerConnection, {
    switchRoute: () => void
    settled: () => void
    before?: ReturnType<typeof reading>
    switching?: string
  }>()

  watch(pc: RTCPeerConnection, switchRoute: () => void, settled: () => void) {
    this.#routes.set(pc, { switchRoute, settled })
  }

  // Native recovery can win the race. Only an early restart needs
  // confirmation when the browser stays connected throughout.
  restarting(pc: RTCPeerConnection) {
    if (!this.#routes.get(pc)?.switching) this.#routes.delete(pc)
  }

  update(pc: RTCPeerConnection, stats: readonly StatLike[]) {
    const route = this.#routes.get(pc)
    if (!route) return
    const previous = route.before
    const next = pc.signalingState === 'stable' ? reading(stats) : undefined
    route.before = next
    if (!next) return
    if (route.switching) {
      if (next.state === 'succeeded' && next.id !== route.switching && pc.connectionState === 'connected') {
        this.#routes.delete(pc)
        route.settled()
      }
      return
    }
    if (!previous || previous.id !== next.id || next.state !== 'in-progress') return
    const interval = next.timestamp - previous.timestamp
    if (interval >= 1500 && interval <= 3000 && next.timestamp - next.lastPacketReceivedTimestamp >= 2500 &&
        next.lastPacketReceivedTimestamp === previous.lastPacketReceivedTimestamp &&
        next.bytesReceived === previous.bytesReceived && next.responsesReceived === previous.responsesReceived &&
        next.requestsReceived === previous.requestsReceived && next.consentRequestsSent >= previous.consentRequestsSent + 4 &&
        (pc.connectionState === 'connected' || pc.connectionState === 'disconnected')) {
      route.switching = next.id
      route.switchRoute()
    }
  }
}
