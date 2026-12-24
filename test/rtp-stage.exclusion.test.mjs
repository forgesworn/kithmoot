import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { assertExclusion, verifyExclusion } from './rtp-stage.exclusion.mjs'

const open = { transports: 1, closed: false, state: 'connected', received: [['0', 6]] }
const closed = { transports: 1, closed: true, state: 'closed', received: [] }

test('reports either observed flat counters or a sustained closure during replacement', async () => {
  await Promise.all([open, closed].map(async last => {
    const proof = {}
    await verifyExclusion(async () => last, open, open, 2, proof)
    assertExclusion(proof)
    if (last.closed) {
      assert.equal(proof.exclusionEvidence, 'closed')
      assert(proof.firstClosedSampleMs >= proof.lastOpenSampleMs)
      assert(!Object.hasOwn(proof, 'removedPacketsDuringSample'))
      assert.throws(() => assertExclusion({ ...proof, removedPacketsDuringSample: 0 }))
    } else {
      assert.equal(proof.exclusionEvidence, 'counters-flat')
      assert.equal(proof.removedPacketsDuringSample, 0)
      assert.throws(() => assertExclusion({ ...proof, removedPacketsDuringSample: undefined }))
    }
    assert.throws(() => assertExclusion({ ...proof, exclusionMs: 1099 }))
  }))
})

test('rejects inconsistent closure, reopening, lost counters or a single new packet', async () => {
  await assert.rejects(verifyExclusion(async () => open, open, closed, 2, {}), /reopened/)
  await assert.rejects(verifyExclusion(async () => open, open, { ...closed, closed: false }, 2, {}), /Inconsistent/)
  for (const received of [[], [['0', 5]], [['0', 7]], [['1', 6]]]) {
    await assert.rejects(verifyExclusion(async () => ({ ...open, received }), open, open, 2, {}),
      /Missing guest receiver evidence|still receiving/)
  }
})
