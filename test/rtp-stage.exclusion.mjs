import { strict as assert } from 'node:assert'
import { setTimeout as delay } from 'node:timers/promises'

// Observe the removed guest while the replacement audience is streaming.
export async function verifyExclusion(guest, prior, excluded, epoch, proof) {
  const guestTracks = prior.received.length
  let start = performance.now(), polls = 0, closed = false, lastOpenMs
  let last = excluded
  // Closing a browser connection discards its counters. Check every
  // available sample, and on closure require a whole additional
  // observation interval with the connection closed. Never interpret
  // a missing receiver as a zero count, or delay actual teardown.
  for (;;) {
    assert.equal(last.transports, 1)
    assert.equal(last.closed, last.state === 'closed', 'Inconsistent guest closure')
    if (last.closed) {
      if (!closed && polls) {
        proof.lastOpenSampleMs = lastOpenMs
        proof.firstClosedSampleMs = Math.round(performance.now() - start)
        start = performance.now()
      }
      closed = true
    } else {
      assert(!closed, 'Guest transport reopened')
      assert(last.received.length === guestTracks && last.received.every(([mid, n], i) =>
        mid === prior.received[i][0] && n >= prior.received[i][1]), 'Missing guest receiver evidence')
      assert.deepEqual(last.received, excluded.received, 'Guest still receiving media')
      lastOpenMs = Math.round(performance.now() - start)
    }
    polls++
    if (performance.now() - start >= 1100) break
    await delay(100)
    last = await guest()
  }
  if (!closed) proof.removedPacketsDuringSample = 0
  proof.exclusionMs = Math.floor(performance.now() - start)
  proof.guestSamples = polls
  proof.replacementEpoch = epoch
  proof.guestTracksBefore = prior.received.length
  proof.guestTransportAfter = last.state
  proof.exclusionEvidence = closed ? 'closed' : 'counters-flat'
}

// A verified closure loses its WebRTC counters. A login refusal by
// itself is never proof of what happened to the original media path.
export function assertExclusion(proof) {
  assert(proof.exclusionMs >= 1100 && proof.guestSamples >= 2 && proof.guestTracksBefore > 0)
  if (proof.exclusionEvidence === 'closed') {
    assert.equal(proof.guestTransportAfter, 'closed')
    assert(!Object.hasOwn(proof, 'removedPacketsDuringSample'))
  } else {
    assert.equal(proof.exclusionEvidence, 'counters-flat')
    assert.notEqual(proof.guestTransportAfter, 'closed')
    assert.equal(proof.removedPacketsDuringSample, 0)
  }
}
