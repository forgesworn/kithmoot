import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { attachNearbyBluetooth } from '../nearby-bluetooth.mjs'

function chooser() {
  const contents = new EventEmitter()
  const updates = []
  const frame = { send: (...args) => updates.push(args) }
  contents.mainFrame = frame
  const picker = attachNearbyBluetooth(contents, () => true)
  const answers = []
  function discover(...devices) {
    let prevented = false
    contents.emit('select-bluetooth-device', { preventDefault() { prevented = true } }, devices, selected => answers.push(selected))
    assert.equal(prevented, true)
  }
  return { contents, frame, picker, updates, answers, discover }
}

test('Nearby Bluetooth selects only a current device from the armed window', () => {
  const { picker, frame, updates, answers, discover } = chooser()
  const phone = { deviceId: 'phone', deviceName: 'Phone' }
  const tablet = { deviceId: 'tablet', deviceName: '\u202eTablet' }
  discover(phone)
  assert.deepEqual(answers.splice(0), [''])
  assert.deepEqual(updates, [])
  assert.equal(picker.arm('current', frame), true)
  assert.equal(picker.arm('another', frame), false)
  discover(phone)
  discover(tablet)
  assert.deepEqual(updates.at(-1), ['desktop:nearby-bluetooth:devices', 'current', [{ id: 'tablet', name: 'Tablet' }]])
  assert.equal(picker.choose('current', frame, 'phone'), false)
  assert.equal(picker.choose('current', {}, 'tablet'), false)
  assert.equal(picker.choose('another', frame, 'tablet'), false)
  assert.deepEqual(answers, [])
  assert.equal(picker.choose('current', frame, 'tablet'), true)
  assert.equal(picker.choose('current', frame, 'tablet'), false)
  assert.deepEqual(answers, ['tablet'])
})

test('closing the chooser or navigating cancels the outstanding request', () => {
  const { contents, picker, frame, answers, discover } = chooser()
  assert.equal(picker.arm('first', frame), true)
  discover()
  assert.equal(picker.choose('first', frame, ''), true)
  assert.equal(picker.arm('next', frame), true)
  discover()
  contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
  assert.deepEqual(answers, [''])
  contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
  assert.deepEqual(answers, ['', ''])
  assert.equal(picker.choose('next', frame, ''), false)
})
