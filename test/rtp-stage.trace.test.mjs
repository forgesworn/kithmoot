import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { PacketRing, controlSpans } from './rtp-stage.trace.mjs'

test('keeps only the most recent packets in arrival order', () => {
  const ring = new PacketRing(3)
  assert.deepEqual(ring.rows(), [])
  for (let i = 0; i < 5; i++) ring.add(i, i + .04, i + .06)
  assert.deepEqual(ring.rows(), [[2, 2, 2.1], [3, 3, 3.1], [4, 4, 4.1]])
  assert.throws(() => new PacketRing(0), /Invalid packet ring/)
  assert.throws(() => new PacketRing(1e6), /Invalid packet ring/)
})

test('records an unfinished control request and bounds the history', () => {
  const spans = controlSpans(2)
  spans.begin('dropped', 1)
  spans.begin('sample', 32)()
  spans.begin('playback', 32)
  const rows = spans.rows()
  assert.deepEqual(rows.map(r => r[0]), ['sample', 'playback'])
  assert(rows[0][3] >= rows[0][2])
  assert.equal(rows[1][3], null)
})
