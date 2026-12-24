import { confirmRtpRelayPair } from '../app/src/forwarded-rtp-route.js'

// Browser-local reports only. Never publish candidate IDs or addresses.
// A pending consent check cannot pass without both a new response and
// successful ICE on the original pair. Include every wait in the clock.
export async function playoutReport(peer: RTCPeerConnection, signal: AbortSignal) {
  const deadline = performance.now() + 300
  function remaining() {
    const ms = deadline - performance.now()
    if (ms <= 0 || signal.aborted || peer.connectionState !== 'connected' ||
        !['connected', 'completed'].includes(peer.iceConnectionState)) throw Error('Interrupted relay observation')
    return ms
  }
  let stats!: RTCStatsReport, first: number | undefined, latest: number | undefined
  const retries = await confirmRtpRelayPair({
    async getStats() {
      stats = await peer.getStats()
      const transport = [...stats.values()].find(s => s.type === 'transport')
      const pair = transport && stats.get(transport.selectedCandidatePairId)
      latest = pair?.responsesReceived
      if (pair?.state === 'in-progress') {
        if (!Number.isSafeInteger(latest) || latest! < 0) throw Error('Missing consent counter')
        first ??= latest
      }
      return stats
    },
  }, signal, remaining, 'playout')
  remaining()
  if (retries && (first === undefined || latest === undefined || !Number.isSafeInteger(latest) || latest <= first))
    throw Error('No fresh consent on the selected relay')
  return { stats, retries }
}
