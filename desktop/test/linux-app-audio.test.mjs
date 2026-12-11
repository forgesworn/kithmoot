import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLinuxAppAudio } from '../linux-app-audio.mjs'

const stream = (index, pid, name) => ({
  index, sink: 1,
  properties: { 'application.process.id': String(pid), 'application.name': name, 'object.serial': String(index + 20) },
})

function fixture({ choose = options => options[0], streams = () => [stream(4, 2, 'KithMoot'), stream(8, 3, 'Player')] } = {}) {
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.kill = () => { child.killed = true }
  const sent = [], starts = []
  const capture = createLinuxAppAudio({
    ownPids: () => [2], choose, send: (...args) => sent.push(args),
    list: async type => type === 'sinks' ? [{ index: 1, monitor_source: 'test.monitor' }] : streams(),
    start: (...args) => {
      starts.push(args)
      queueMicrotask(() => child.emit('spawn'))
      return child
    },
  })
  return { capture, child, sent, starts }
}

test('only the explicitly selected external app can reach the screen audio stream', async () => {
  const exercise = fixture({ choose: options => {
    assert.deepEqual(options.map(({ label }) => label), ['Player'])
    return options[0]
  } })
  const { capture, child, sent, starts } = exercise
  assert.equal(await capture.open('a', () => true), 'Player')
  assert.equal(starts.length, 1)
  assert.equal(starts[0][0], 'parec')
  assert.ok(starts[0][1].includes('--device=test.monitor'))
  assert.ok(starts[0][1].includes('--monitor-stream=8'))
  assert.ok(starts[0][1].includes('--property=node.dont-reconnect=true'))
  assert.ok(starts[0][1].includes('--property=node.dont-fallback=true'))

  child.stdout.write(Buffer.from([1, 2]))
  assert.equal(sent.length, 0)
  child.stdout.write(Buffer.from([3, 4, 5]))
  assert.deepEqual(sent, [['a', Uint8Array.of(1, 2, 3, 4)]])
  child.stdout.write(Buffer.from([6, 7, 8]))
  assert.equal(sent.length, 1)
  capture.ack('a')
  child.stdout.write(Buffer.alloc(24_000, 9))
  assert.equal(sent.at(-1)[1].length, 19_200)
  capture.stop('b')
  assert.equal(child.killed, undefined)
  capture.stop('a')
  assert.equal(child.killed, true)
  child.emit('exit')
  assert.equal(sent.length, 2)
})

test('closing the share or changing its selected app during the chooser starts no capture', async () => {
  let allow = true
  let inputs = [stream(8, 3, 'Player')]
  const closed = fixture({
    streams: () => inputs,
    choose: options => { allow = false; return options[0] },
  })
  assert.equal(await closed.capture.open('a', () => allow), null)
  assert.equal(closed.starts.length, 0)
  const changed = fixture({
    streams: () => inputs,
    choose: options => { inputs = [stream(8, 7, 'Different player')]; return options[0] },
  })
  await assert.rejects(changed.capture.open('b', () => true), /stopped playing/)
  assert.equal(changed.starts.length, 0)
})
