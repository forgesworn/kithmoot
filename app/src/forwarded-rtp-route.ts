/** A signed answer alone does not tell us which route WebRTC is using.
 * Check again before enabling sources. Never return the raw report. */
export function requireRtpRelayPair(stats: RTCStatsReport) {
  const rows = [...stats.values()]
  const transports = rows.filter(v => v.type === 'transport')
  // Log only the failing check. Stats can contain addresses, identifiers
  // and relay URLs. Neither an extra transport nor a missing pair may
  // be ignored, even if a previous sample showed a connected peer.
  if (transports.length !== 1) throw Error('Unverified selected RTP route (transport count)')
  const pair = stats.get(transports[0].selectedCandidatePairId)
  if (!pair || pair.type !== 'candidate-pair') throw Error('Unverified selected RTP route (missing pair)')
  if (rows.some(v => v.type === 'candidate-pair' && v.selected === true && v !== pair))
    throw Error('Unverified selected RTP route (conflicting selection)')
  if (pair.state !== 'succeeded') throw Error('Unverified selected RTP route (pair state)')
  const origin = stats.get(pair.localCandidateId), destination = stats.get(pair.remoteCandidateId)
  if (origin?.type !== 'local-candidate' || destination?.type !== 'remote-candidate')
    throw Error('Unverified selected RTP route (missing candidates)')
  if (origin.candidateType !== 'relay' || destination.candidateType !== 'relay')
    throw Error('Unverified selected RTP route (candidate type)')
}
