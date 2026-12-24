import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { audioWindow, audioTransport } from './rtp-stage.sound.mjs'

function trial(count = 3) {
  const owners = Array.from({ length: count }, (_, i) => i)
  const slots = owners.flatMap(owner => (owner < 2 ? [false, true] : [false])
    .flatMap(screen => [false, true].map(video => ({ owner, video, screen, id: 'private' }))))
  const clients = owners.map(client => ({
    workerMs: 3000, openMs: 60, sealMs: 10, videoMs: 25,
    tracks: slots.map(({ owner, video }) => video ? null : {
      local: owner === client, ms: 3000, packets: 150, frames: 150, rejected: 0, audible: true,
      samples: 144000, rendered: 144000, emitted: 144000, concealed: 0,
      gapMs: 24, lost: 0, discarded: 0, quiet: 0, longestMs: 0, jitterMs: 4,
    }),
  }))
  const operator = {
    states: slots.map(({ owner, screen, video }) => ({ input: 100,
      copies: owners.map(client => owner === client || (video && !screen) ? 0 : 100) })),
    elapsedMs: 2000, workers: [{ maxToRouterMs: 2, maxToWorkerMs: 3, maxAgeMs: 5, loopMs: 2, cpuMs: 65 }],
  }
  return { clients, operator, read: () => audioWindow(slots, clients, operator) }
}

test('rates use the respective observation intervals and never include identifiers', () => {
  const result = trial(32).read()
  assert.equal(result.output.paths, 1054)
  assert.equal(result.readyListeners, 32)
  assert.equal(result.maxOpenPercent, 2)
  assert.equal(result.output.forwarded.min, 50)
  assert.equal(result.output.received.max, 50)
  assert.equal(result.input.entered.min, 50)
  assert.equal(result.missing, null)
  assert(!JSON.stringify(result).includes('private'))
})

test('distinguishes an unmatched tone with signal from absent output and absent packets', () => {
  const { clients, read } = trial()
  Object.assign(clients[1].tracks[0], { audible: false, concealed: 72000, lost: -1 })
  Object.assign(clients[1].tracks[2], { audible: false, frames: 0, packets: 0, samples: 0,
    quiet: 144000, longestMs: 3000, emitted: 0 })
  const result = read()
  assert.equal(result.microphoneMisses, 1)
  assert.equal(result.shareMisses, 1)
  assert.equal(result.readyListeners, 2)
  assert.equal(result.missing.paths, 2)
  assert.equal(result.missing.concealed.median, 50)
  for (const key of ['over150', 'noFrames', 'noPackets', 'noPlayout', 'silent']) assert.equal(result.missing[key], 1)
})

test('refuses missing or regressed readings, self copies and camera traffic', () => {
  for (const change of [
    t => { t.clients[1].tracks[0].rejected = -1 },
    t => { delete t.clients[1].tracks[0].emitted },
    t => { delete t.clients[0].tracks[0].packets },
    t => { t.clients[1].workerMs = 0 },
    t => { t.operator.states[1].copies[2] = 1 },
    t => { t.operator.states[0].copies[0] = 1 },
  ]) {
    const t = trial()
    change(t)
    assert.throws(t.read)
  }
})

test('compares routes, worker writes and private relay counts without conflating the intervals', () => {
  const { operator } = trial()
  Object.assign(operator.workers[0], { writes: 1397, skipped: 0, gcTotalMs: 15, gcMaxMs: 11 })
  const start = { stage: 'sound-start', ms: 6100, allocations: 6, forwardedPackets: 250,
    droppedPackets: 2, udpForwardedBytes: 25000, streamForwardedBytes: 0 }
  const end = { ...start, stage: 'sound-end', ms: 8117, forwardedPackets: 5100, udpForwardedBytes: 555000 }
  const wire = audioTransport(operator, start, end, 3)
  assert.deepEqual([wire.copies, wire.writes, wire.relayPackets], [1400, 1397, 4850])
  assert.deepEqual([wire.operatorMs, wire.relayMs], [2000, 2017])
  assert.throws(() => audioTransport(operator, start, { ...end, allocations: 5 }, 3))
  assert.throws(() => audioTransport(operator, start, { ...end, droppedPackets: 1 }, 3))
})
