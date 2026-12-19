import { readFileSync } from 'node:fs'
import { ed25519 } from '@noble/curves/ed25519.js'
import { bytesToHex } from '@noble/hashes/utils'
import { expect, it } from 'vitest'
import { initSync } from './vendor/fleetwing/forgesworn_sframe.js'
import { slotCipher } from './fleetwing-frames.js'
import { memoryDeviceStore } from './device-store.js'
import { loadFleetwing, saveFleetwing } from './fleetwing-calls.js'
import { SLOT_ORDER } from '../../src/peer-slots.js'
import { pairBinding } from '../../src/fleetwing.js'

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
