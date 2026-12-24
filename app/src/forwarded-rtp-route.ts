import { relayOnly } from '../../src/realtime/rtp-layout.js'

/** An interface that cannot reach the relay keeps gathering for half a
 * minute, while another found its way at once. Nothing new for this long
 * means that what can be reached has been. */
const QUIET_MS = 300

/** A prepared peer or ICE restart can briefly report the previous round
 * as complete before its new local offer contains any candidates. Require
 * both facts on this offer. The renewal path owns its own abort deadline.
 * A connection that is being mended is `broken` until this is done. */
export function gatherRtpRelayOffer(peer: RTCPeerConnection, signal: AbortSignal, timeoutMs?: number, broken = false) {
  return new Promise<void>((resolve, reject) => {
    const timer = timeoutMs === undefined ? undefined : setTimeout(failed, timeoutMs)
    let quiet: ReturnType<typeof setTimeout> | undefined
    function clear() {
      clearTimeout(timer)
      clearTimeout(quiet)
      peer.removeEventListener('icegatheringstatechange', check)
      peer.removeEventListener('icecandidate', check)
      peer.removeEventListener('connectionstatechange', check)
      signal.removeEventListener('abort', failed)
    }
    function failed() { clear(); reject(Error('Relay gathering interrupted')) }
    function done() { clear(); resolve() }
    function check() {
      if (signal.aborted || (broken ? ['closed'] : ['closed', 'failed', 'disconnected']).includes(peer.connectionState)) return failed()
      const complete = peer.iceGatheringState === 'complete', local = peer.localDescription
      if (!local || local.type !== 'offer') return complete ? failed() : undefined
      if (!/^\s*a=candidate:/im.test(local.sdp)) return
      if (!relayOnly(local.sdp)) return failed()
      if (complete) return done()
      clearTimeout(quiet)
      quiet = setTimeout(done, QUIET_MS)
    }
    peer.addEventListener('icegatheringstatechange', check)
    peer.addEventListener('icecandidate', check)
    peer.addEventListener('connectionstatechange', check)
    signal.addEventListener('abort', failed, { once: true })
    check()
  })
}

export function boundedRtpSetup<T>(result: Promise<T>, signal: AbortSignal, ms: number) {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(failed, ms)
    function clear() {
      clearTimeout(timer)
      signal.removeEventListener('abort', failed)
    }
    function failed() { clear(); reject(Error('Private call setup interrupted')) }
    signal.addEventListener('abort', failed, { once: true })
    if (signal.aborted) failed()
    result.then(value => { clear(); resolve(value) }, error => { clear(); reject(error) })
  })
}

function waitForSample(signal: AbortSignal, delay: number) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve() }, delay)
    function cancel() { clearTimeout(timer); reject(Error('Relay observation interrupted')) }
    if (signal.aborted) cancel()
    else signal.addEventListener('abort', cancel, { once: true })
  })
}

/** Gather fresh proof on each setup and again before enabling sources.
 * Never return the raw report or carry an observation between operations.
 * Only a complete, unambiguous relay pair still checking can be retried. */
export async function confirmRtpRelayPair(peer: Pick<RTCPeerConnection, 'getStats'>, signal: AbortSignal,
    remaining: () => number, phase: 'capture' | 'offer' | 'playout') {
  let selection: string | undefined
  // During a staggered startup another device can already be sending.
  // Recheck that exact pair within the one-second capture deadline.
  const delays = phase === 'capture' ? [20, 40, 80, 100, 150, 200, 250] : [20, 40, 80, 100]
  // Some WebRTC versions show a healthy pair as checking for a whole round
  // trip after each keepalive. Setup sends no media yet, so it can wait
  // longer for that same pair on a slow path. It never accepts another.
  if (phase === 'offer') while (delays.length < 26) delays.push(100)
  for (let sample = 0; ; sample++) {
    const timeout = remaining()
    const stats = await boundedRtpSetup(peer.getStats(), signal, timeout)
    remaining()
    const route = observeRtpRelayPair(stats)
    if (selection !== undefined && selection !== route.selection) throw Error('Changed selected RTP route')
    if (route.confirmed) return sample
    selection = route.selection
    if (sample >= delays.length) throw Error('Unverified selected RTP route (pair state) after ' + (sample + 1) + ' checks')
    await waitForSample(signal, Math.min(delays[sample], remaining()))
  }
}

/** During setup a connected peer may still report an in-progress
 * check. No other incomplete report is eligible for another sample.
 * The opaque comparison value is local to this setup and never logged. */
function observeRtpRelayPair(stats: RTCStatsReport) {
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
