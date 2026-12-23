import { strict as assert } from 'node:assert'
import { collectRtpRequests, sealRtpChallenges } from '../dist/src/realtime/rtp-readiness.js'

// Local keeper policy for the generated-media trial. The roster is read
// from a joined room independently of the encrypted publication requests.
// Allow presentation by the first two fixture devices only.
export function trialAudience(node, round, devices, roster, joined, authoritySk) {
  assert.equal(roster.length, devices.length)
  const allowed = devices.map((device, i) => {
    const row = roster.find(m => m.device === device)
    assert(row)
    const known = joined[i]
    if (known) assert(known.room === round.room && known.epoch === round.epoch && known.device === device &&
      known.join === row.join && known.sid === row.sid && known.participant === row.participant)
    return { ...row, roles: i < 2 ? ['mic', 'camera', 'screen', 'screen-audio'] : ['mic', 'camera'] }
  })
  return {
    challenges: sealRtpChallenges(node, round, allowed, authoritySk),
    collect(events) {
      const plan = collectRtpRequests(node, round, allowed, events, authoritySk)
      assert(plan.members.every((m, i) => allowed[i].roles.every(role => m.tracks[role])))
      return plan
    },
  }
}
