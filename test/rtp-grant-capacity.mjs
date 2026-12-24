// Same node, same synthetic participants. No WebRTC media or sockets
// to real rooms. Verify login capacity independently of browser load.
import { strict as assert } from 'node:assert'
import { randomBytes } from 'node:crypto'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { deriveRoom } from '../dist/src/room.js'
import { pairedRoom } from './rtp-stage.paired.mjs'

for (const mode of ['shared', 'separate-room', 'room-bound']) {
  const operatorRoom = mode === 'separate-room', forwarderGrant = mode === 'room-bound'
  const authoritySk = generateSecretKey(), children = []
  const keys = Array.from({ length: 32 }, () => generateSecretKey())
  const room = deriveRoom(randomBytes(32)).roomId
  try {
    const desk = await pairedRoom({ room, authoritySk, children, pages: Array(32), events: true, operatorRoom, forwarderGrant })
    await desk.operatorLogin()
    for (const [i, key] of keys.entries()) {
      await desk.admit(i, getPublicKey(key))
      if (mode === 'shared' && i === 31) {
        await assert.rejects(desk.probeLogin(i, key), { status: 429 })
        await desk.withdraw(30)
        await assert.rejects(desk.probeLogin(30, keys[30]), { status: 403 })
      }
      await desk.probeLogin(i, key)
    }
    assert.equal(!!desk.proof.forwarderGrant, forwarderGrant)
    if (mode !== 'shared') {
      assert(desk.proof.operatorExcluded)
      await assert.rejects(desk.probeLogin(0, keys[0], true), { status: 403 })
      await desk.retireOperator()
      await desk.probeLogin(31, keys[31])
    }
    console.log(JSON.stringify({ mode, operatorRoom, simultaneousMembers: mode === 'shared' ? 31 : 32,
      sharedLimitObserved: mode === 'shared', operatorWithdrawn: !!desk.proof.operatorWithdrawn }))
  } finally {
    for (const key of [...keys, authoritySk]) key.fill(0)
    for (const stop of children.reverse()) await stop()
  }
}
