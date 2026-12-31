import type { RTCPeerConnectionLike } from './peer.js'

// Some engines trickle candidates without adding them to the local SDP.
// Keep only the fact that this connection found a path to try, never its
// address. A later restart on the same connection gets the usual budget.
const gathered = new WeakSet<object>()

export function noteLocalCandidate(pc: object, candidate: RTCIceCandidateInit): void {
  if (candidate.candidate) gathered.add(pc)
}

export function gatheredNothing(pc: Pick<RTCPeerConnectionLike, 'iceGatheringState' | 'localDescription' | 'currentLocalDescription'>): boolean {
  if (pc.iceGatheringState !== 'complete' || gathered.has(pc)) return false
  const sdp = (pc.localDescription ?? pc.currentLocalDescription)?.sdp
  return !!sdp && !/^a=candidate:/m.test(sdp)
}
