// Same node, same synthetic participants. No WebRTC media or sockets
// to real rooms. Verify login capacity independently of browser load.
import { strict as assert } from 'node:assert'
import { randomBytes } from 'node:crypto'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { deriveRoom } from '../dist/src/room.js'
import { pairedRoom } from './rtp-stage.paired.mjs'

for (const operatorRoom of [false, true]) {
  const authoritySk = generateSecretKey(), children = []
  const keys = Array.from({ length: 32 }, () => generateSecretKey())
  const room = deriveRoom(randomBytes(32)).roomId
  try {
    const desk = await pairedRoom({ room, authoritySk, children, pages: Array(32), events: true, operatorRoom })
    await desk.operatorLogin()
    for (const [i, key] of keys.entries()) {
      await desk.admit(i, getPublicKey(key))
      if (!operatorRoom && i === 31) {
        await assert.rejects(desk.probeLogin(i, key), { status: 429 })
        await desk.withdraw(30)
        await assert.rejects(desk.probeLogin(30, keys[30]), { status: 403 })
      }
      await desk.probeLogin(i, key)
    }
    if (operatorRoom) {
      await assert.rejects(desk.probeLogin(0, keys[0], true), { status: 403 })
      await desk.retireOperator()
      await desk.probeLogin(31, keys[31])
    }
    console.log(JSON.stringify({ operatorRoom, simultaneousMembers: operatorRoom ? 32 : 31,
      sharedLimitObserved: !operatorRoom, operatorWithdrawn: !!desk.proof.operatorWithdrawn }))
  } finally {
    for (const key of [...keys, authoritySk]) key.fill(0)
    for (const stop of children.reverse()) await stop()
  }
}
