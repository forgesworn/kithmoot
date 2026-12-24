import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { WaylandWindowCapture } from '../wayland-window-capture.mjs'

function fixture() {
  const helpers = []
  const messages = []
  const frame = {}
  const controller = new WaylandWindowCapture('/test/window-helper', (_executable, args) => {
    const helper = Object.assign(new EventEmitter(), {
      args,
      stdout: new PassThrough(),
      kill() { this.stopped = true },
    })
    helpers.push(helper)
    return helper
  })
  const arm = (lease, pointer = 'shown') =>
    controller.arm(lease, frame, () => true, message => { messages.push(message); return true }, pointer)
  return { frame, controller, helpers, messages, arm }
}

function picture(width, height, pixels) {
  const header = Buffer.alloc(8)
  header.writeUInt32LE(width, 0)
  header.writeUInt32LE(height, 4)
  return Buffer.concat([header, Buffer.from(pixels)])
}

test('starts only for the armed frame and waits for its acknowledgement', async () => {
  const { controller, frame, helpers, messages, arm } = fixture()
  assert.equal(arm('first'), true)
  assert.equal(controller.consume({}), false)
  assert.equal(helpers.length, 0)
  assert.equal(controller.consume(frame), true)
  assert.equal(controller.consume(frame), false)
  const [helper] = helpers
  const one = picture(1, 1, [9, 16, 32, 255])
  const two = picture(2, 1, [63, 71, 83, 255, 17, 33, 51, 255])
  for (const part of [one.subarray(0, 4), one.subarray(4, 9)]) {
    helper.stdout.write(part)
    await setImmediate()
    assert.deepEqual(messages, [])
  }
  helper.stdout.write(Buffer.concat([one.subarray(9), two]))
  await setImmediate()
  assert.deepEqual(messages, [{ width: 1, height: 1, rgba: one.subarray(8) }])
  controller.acknowledge('first', {})
  assert.equal(messages.length, 1)
  controller.acknowledge('first', frame)
  assert.deepEqual(messages[1], { width: 2, height: 1, rgba: two.subarray(8) })
  controller.stop('first', {})
  assert.equal(helper.stopped, undefined)
  controller.stop('first', frame)
  assert.equal(helper.stopped, true)
  assert.deepEqual(messages[2], { error: null })
})

test('leaving a picker unused starts no helper and releases its slot', () => {
  const { controller, frame, helpers, messages, arm } = fixture()
  assert.equal(arm('unused'), true)
  assert.equal(controller.disarmIfUnused('unused', {}), false)
  assert.equal(controller.disarmIfUnused('unused', frame), true)
  assert.equal(controller.consume(frame), false)
  assert.equal(helpers.length, 0)
  assert.match(messages[0].error, /system picker/)
  assert.equal(arm('next'), true)
  controller.stopAll()
})

test('keeps each window independent and rejects a frame exceeding the bound', async () => {
  const { controller, frame, helpers, messages, arm } = fixture()
  for (const lease of ['first', 'second', 'third', 'fourth']) {
    assert.equal(arm(lease), true)
    assert.equal(controller.consume(frame), true)
  }
  assert.equal(arm('fifth'), false)
  helpers[0].stdout.write(picture(1921, 1, []))
  await setImmediate()
  assert.match(messages[0].error, /invalid window frame/)
  assert.equal(helpers[0].stopped, true)
  assert.equal(helpers[1].stopped, undefined)
  helpers[1].emit('exit', 0)
  assert.deepEqual(messages[1], { error: null })
  assert.equal(arm('fifth'), true)
  controller.stopAll()
  assert.ok(helpers.every(helper => helper.stopped))
})

test('passes the pointer choice to the helper as its one argument', () => {
  const { controller, frame, helpers, arm } = fixture()
  for (const pointer of ['shown', 'larger', 'hidden']) {
    assert.equal(arm(pointer, pointer), true)
    assert.equal(controller.consume(frame), true)
  }
  assert.deepEqual(helpers.map(helper => helper.args), [['--pointer=shown'], ['--pointer=larger'], ['--pointer=hidden']])
  controller.stopAll()
})

test('refuses a share without a known pointer choice and starts nothing', () => {
  const { controller, frame, helpers, arm } = fixture()
  for (const pointer of [undefined, '', 'Hidden', 'none', '--pointer=hidden', ['hidden'], { toString: () => 'hidden' }])
    assert.equal(controller.arm('bad', frame, () => true, () => true, pointer), false)
  assert.equal(controller.consume(frame), false)
  assert.equal(helpers.length, 0)
  assert.equal(arm('good', 'hidden'), true)
  controller.stopAll()
})

test('explains a pointer the desktop cannot leave out, only before any picture', async () => {
  const { controller, frame, helpers, messages, arm } = fixture()
  assert.equal(arm('first', 'hidden'), true)
  assert.equal(controller.consume(frame), true)
  helpers[0].emit('exit', 3)
  assert.match(messages[0].error, /can’t leave the pointer out.*To share a window.*Settings › Calls/)
  assert.equal(arm('second', 'hidden'), true)
  assert.equal(controller.consume(frame), true)
  helpers[1].stdout.write(picture(1, 1, [1, 2, 3, 255]))
  await setImmediate()
  helpers[1].emit('exit', 3)
  assert.deepEqual(messages.at(-1), { error: null })
  assert.equal(arm('third', 'shown'), true)
  assert.equal(controller.consume(frame), true)
  helpers[2].emit('exit', 1)
  assert.match(messages.at(-1).error, /could not start sharing/)
})
