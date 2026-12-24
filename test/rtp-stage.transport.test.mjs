import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { packetBatches } from './rtp-stage.transport.mjs'

test('keeps packets ordered, bounds each message and flushes before a worker sample', async () => {
  const sent = []
  const q = packetBatches(batch => sent.push(batch))
  for (let i = 0; i < 35; i++) q.push(i)
  assert.deepEqual(sent.map(b => b.length), [16, 16])
  q.flush()
  assert.deepEqual(sent.map(b => b.length), [16, 16, 3])
  q.push(35)
  await nextTurn()
  assert.deepEqual(sent.flat(), Array.from({ length: 36 }, (_, i) => i))
  assert.equal(sent.length, 4)
})

test('cancels a pending generation without a final write', async () => {
  const sent = []
  const q = packetBatches(batch => sent.push(batch))
  q.push(1)
  q.cancel()
  q.flush()
  await nextTurn()
  assert.deepEqual(sent, [])
})
