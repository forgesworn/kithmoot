import { readFileSync } from 'node:fs'
import { ed25519 } from '@noble/curves/ed25519.js'
import { bytesToHex } from '@noble/hashes/utils'
import { expect, it, vi } from 'vitest'
import { initSync } from './vendor/fleetwing/forgesworn_sframe.js'
import { slotCipher } from './fleetwing-frames.js'
import { memoryDeviceStore } from './device-store.js'
import { FleetwingCalls, UNAVAILABLE, fleetwingNotices, loadFleetwing, saveFleetwing } from './fleetwing-calls.js'
import { SLOT_ORDER } from '../../src/peer-slots.js'
import { pairBinding } from '../../src/fleetwing.js'
import type { ParticipantView } from '../../src/session.js'

initSync({ module: readFileSync('app/src/vendor/fleetwing/forgesworn_sframe_bg.wasm') })
const fresh = (n: number) => crypto.getRandomValues(new Uint8Array(n))

it('requires an explicit saved choice and reports unavailable storage', () => {
  const store = memoryDeviceStore()
  expect(loadFleetwing(store)).toBe(false)
  expect(saveFleetwing(store, true)).toBe(true)
  expect(loadFleetwing(store)).toBe(true)
  expect(saveFleetwing(store, false)).toBe(true)
  expect(loadFleetwing(store)).toBe(false)
  expect(saveFleetwing({ ...store, set() { throw Error('full') } }, true)).toBe(false)
})

const view = (device: string, signed: Pick<ParticipantView, 'fleetwingDevices' | 'fleetwingReadyDevices'> = {}, call = 'call'): ParticipantView =>
  ({ participant: `person-${device}`, devices: [], tracks: [], call: { id: call, since: 1, devices: [device] }, ...signed })
const me = view('me', { fleetwingDevices: ['me'] })
const requires = view('other', { fleetwingDevices: ['other'] })
const able = view('other', { fleetwingReadyDevices: ['other'] })
const requiresAndReady = view('other', { fleetwingDevices: ['other'], fleetwingReadyDevices: ['other'] })
const incapable = view('old')
const waiting = { failed: false, received: false }
const received = { failed: false, received: true }

const PREPARING = 'Preparing signed media…'
const MISMATCH = 'Some devices cannot exchange media yet. If this continues, update KithMoot on those devices to use signed media.'
const NOT_STARTED = 'Some devices cannot exchange media with you. This device could not start Fleetwing. Try an updated app or Chromium browser.'
const FAILED = 'A Fleetwing connection failed. Leave and rejoin to retry. No automatic fallback.'
const WAITING = ['Fleetwing required · Waiting for signed media',
  'This device has not checked a signed frame since it joined the call. That is normal until somebody else’s sound or picture arrives.']
const RECEIVED = ['Fleetwing · Received signed media',
  'This device has received and checked at least one signed frame since it joined the call. One frame cannot verify everyone in the call or cover every device, microphone or picture.']

type Notices = Parameters<typeof fleetwingNotices>
interface Said { says: string; mode?: Notices[0]; views: ParticipantView[]; required?: boolean; preparation?: Notices[5]; stage?: string; details?: string[] }

it.each<Said>([
  { says: 'nothing where nobody requires signed media', views: [view('me'), view('other')] },
  { says: 'nothing for this device’s own earlier requirement', required: false, views: [me, view('other')] },
  { says: 'nothing for a requirement on another call', required: false, views: [view('me'), view('other', { fleetwingDevices: ['other'] }, 'another call')] },
  { says: 'that signed media is being prepared', mode: waiting, views: [me, able], preparation: 'preparing', stage: PREPARING },
  { says: 'that one of several devices cannot sign', mode: received, views: [me, able, incapable], stage: MISMATCH },
  { says: 'nothing wrong once that device is ready', mode: waiting, views: [me, able, view('old', { fleetwingReadyDevices: ['old'] })], details: WAITING },
  { says: 'that this device could not start', views: [view('me'), requires], preparation: 'failed', stage: NOT_STARTED },
  { says: 'that a default device cannot yet meet a requirement', views: [view('me'), requires], stage: MISMATCH },
  { says: 'the same while the requiring device is not ready', mode: received, required: false, views: [view('me'), requires], stage: MISMATCH },
  { says: 'a failure, with no reassurance from an earlier frame', mode: { failed: true, received: true }, views: [me, able], stage: FAILED },
  { says: 'that it waits while alone', mode: waiting, views: [me], details: WAITING },
  { says: 'that a signed frame arrived', mode: received, views: [me, able], details: RECEIVED },
  { says: 'the same on a default device meeting a requirement', mode: received, required: false, views: [view('me'), requiresAndReady], details: RECEIVED },
  { says: 'nothing on a default device once the requiring caller has left', mode: received, required: false, views: [view('me'), view('other')] },
])('says $says', ({ mode, views, required, preparation, stage = '', details = [] }) => {
  const said = fleetwingNotices(mode, views, 'call', 'me', required, preparation)
  expect(said).toEqual({ stage, details })
  // A warning on the call and reassurance in its details are never both said.
  expect(said.stage === '' || said.details.length === 0).toBe(true)
})

it('reports a connection asked for before Fleetwing is prepared as failed', () => {
  const changed = vi.fn()
  const calls = new FleetwingCalls(changed)
  expect([calls.failed, calls.received]).toEqual([false, false])
  expect(() => calls.create({} as never)).toThrow(UNAVAILABLE)
  expect([calls.failed, calls.received]).toEqual([true, false])
  expect(changed).toHaveBeenCalledOnce()
  expect(fleetwingNotices(calls, [me], 'call', 'me')).toEqual({ stage: FAILED, details: [] })
})

it.each(SLOT_ORDER)('signs %s, including its clear header, and rejects replay and wrong recipients', role => {
  const from = 'a'.repeat(64), to = 'b'.repeat(64)
  const binding = pairBinding('c'.repeat(32), 2, from, '1'.repeat(32), to, '2'.repeat(32))
  const seed = fresh(32)
  const grant = bytesToHex(fresh(32)) + SLOT_ORDER.map(() =>
    bytesToHex(fresh(48)) + bytesToHex(ed25519.getPublicKey(seed))).join('')
  const direction = { grant, binding, epoch: 2, from, to }
  const sender = slotCipher(role, direction, seed)
  const receiver = slotCipher(role, direction)
  const other = slotCipher(role, { ...direction, to: 'f'.repeat(64) })
  const input = fresh(1024)
  input[0] = 0
  try {
    const frame = sender.transform(input.buffer)
    expect(new Uint8Array(frame).slice(-32)).not.toEqual(input.slice(-32))
    for (const pos of [0, 123, frame.byteLength - 1]) {
      const changed = frame.slice(0)
      new Uint8Array(changed)[pos] ^= 2
      expect(() => receiver.transform(changed)).toThrow()
    }
    expect(() => other.transform(frame)).toThrow()
    expect(new Uint8Array(receiver.transform(frame))).toEqual(input)
    expect(() => receiver.transform(frame)).toThrow()
    input[0] = 1
    expect(new Uint8Array(receiver.transform(sender.transform(input.buffer)))).toEqual(input)
  } finally { sender.free(); receiver.free(); other.free() }
})
