/** A signed answer alone does not tell us which route WebRTC is using.
 * Check again before enabling sources. Never return the raw report. */
export function requireRtpRelayPair(stats: RTCStatsReport) {
  if (!observeRtpRelayPair(stats).confirmed) throw Error('Unverified selected RTP route (pair state)')
}

/** During setup a connected peer may still report an in-progress
 * check. No other incomplete report is eligible for another sample.
 * The opaque comparison value is local to this setup and never logged. */
export function observeRtpRelayPair(stats: RTCStatsReport) {
  const rows = [...stats.values()]
  const transports = rows.filter(v => v.type === 'transport')
  // Log only the failing check. Stats can contain addresses, identifiers
  // and relay URLs. Neither an extra transport nor a missing pair may
  // be ignored, even if a previous sample showed a connected peer.
  if (transports.length !== 1) throw Error('Unverified selected RTP route (transport count)')
  const selected = transports[0].selectedCandidatePairId
  const pair = stats.get(selected)
  if (!selected || typeof selected !== 'string' || !pair || pair.type !== 'candidate-pair')
    throw Error('Unverified selected RTP route (missing pair)')
  if (rows.some(v => v.type === 'candidate-pair' && v.selected === true && v !== pair))
    throw Error('Unverified selected RTP route (conflicting selection)')
  if (pair.state !== 'succeeded' && pair.state !== 'in-progress')
    throw Error('Unverified selected RTP route (pair state)')
  const origin = stats.get(pair.localCandidateId), destination = stats.get(pair.remoteCandidateId)
  if (typeof pair.localCandidateId !== 'string' || !pair.localCandidateId ||
      typeof pair.remoteCandidateId !== 'string' || !pair.remoteCandidateId ||
      origin?.type !== 'local-candidate' || destination?.type !== 'remote-candidate')
    throw Error('Unverified selected RTP route (missing candidates)')
  if (origin.candidateType !== 'relay' || destination.candidateType !== 'relay')
    throw Error('Unverified selected RTP route (candidate type)')
  return { confirmed: pair.state === 'succeeded', selection: JSON.stringify([selected, pair.localCandidateId, pair.remoteCandidateId]) }
}
