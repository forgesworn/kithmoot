import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { ForwardedFleetwing } from '../app/src/forwarded-fleetwing.js'
import { forwardedRtp } from '../app/src/forwarded-rtp.js'
import { initSync } from '../app/src/vendor/fleetwing/forgesworn_sframe.js'
import { SLOT_ORDER, SLOT_KINDS } from '../src/peer-slots.js'
import { newPublication } from '../src/realtime/wire.js'

initSync({ module: readFileSync('app/src/vendor/fleetwing/forgesworn_sframe_bg.wasm') })
const members = ['11', '22', '33'].map(n => ({ device: n.repeat(32), join: n.repeat(16) }))
const audience = { members, room: 'ab'.repeat(32), call: 'bc'.repeat(16), epoch: 3, generation: 'cd'.repeat(16) }

it.each(SLOT_ORDER)('forwards one protected %s to two receivers, rejecting cross-profile and stale frames', role => {
  const [publisher, a, b] = members.map(m => new ForwardedFleetwing(audience, m.device, 'rtp'))
  const legacy = new ForwardedFleetwing(audience, members[1].device)
  const pub = newPublication(members[0].device), grant = publisher.issue(pub, role)
  try {
    expect(() => legacy.accept(pub.sender, pub, role, grant)).toThrow()
    expect(() => forwardedRtp(legacy, pub, role, false)).toThrow()
    for (const endpoint of [a, b]) endpoint.accept(pub.sender, pub, role, grant)
    const seal = forwardedRtp(publisher, pub, role, true)
    const openA = forwardedRtp(a, pub, role, false), openB = forwardedRtp(b, pub, role, false)
    expect(() => forwardedRtp(a, pub, role, false)).toThrow()
    for (const prefix of SLOT_KINDS[role] === 'video' ? [10, 3] : [1]) {
      const raw = Uint8Array.from({ length: 48 }, (_, i) => i + (prefix === 3 ? 1 : 0))
      const bytes = seal(raw.buffer)
      expect(bytes.byteLength).toBeGreaterThan(raw.length)
      expect(new Uint8Array(bytes, 0, prefix)).toEqual(raw.subarray(0, prefix))
      const altered = bytes.slice(0)
      new Uint8Array(altered)[0] ^= 2
      expect(() => openA(altered)).toThrow()
      expect(() => openA(raw.buffer)).toThrow()
      expect(new Uint8Array(openA(bytes))).toEqual(raw)
      expect(new Uint8Array(openB(bytes))).toEqual(raw)
      expect(() => openA(bytes)).toThrow()
    }
    a.close()
    const next = seal(new ArrayBuffer(40))
    expect(() => openA(next)).toThrow()
    expect(openB(next).byteLength).toBe(40)
    publisher.close()
    expect(() => seal(new ArrayBuffer(40))).toThrow()
  } finally {
    grant.key.fill(0)
    for (const endpoint of [publisher, a, b, legacy]) endpoint.close()
  }
})

it('opens the Android RTP fixtures with the same 32-device roster in reverse order', () => {
  const id = (n: number) => n.toString(16).padStart(64, '0')
  const members = Array.from({ length: 32 }, (_, i) => ({ device: id(32 - i), join: id(32 - i).slice(-32) }))
  const listener = new ForwardedFleetwing({ members, room: id(40), call: '12'.repeat(16),
    epoch: 7, generation: '23'.repeat(16) }, id(2), 'rtp')
  try {
    const rows = readFileSync('test/fixtures/forwarded-rtp.txt', 'utf8').trim().split('\n').slice(1)
    expect(rows).toHaveLength(4)
    for (const [i, role] of SLOT_ORDER.entries()) {
      const [label, binding, key, plain, encoded] = rows[i].split(' ')
      expect(label).toBe(role)
      const pub = { sender: id(1), id: (0xa1 + i).toString(16).repeat(16) }
      listener.accept(pub.sender, pub, role, { binding, key: new Uint8Array(32).fill(0x10 + i), verificationKey: Buffer.from(key, 'hex') })
      const open = forwardedRtp(listener, pub, role, false)
      const bytes = Uint8Array.from(Buffer.from(encoded, 'hex'))
      expect(Buffer.from(open(bytes.buffer)).toString('hex')).toBe(plain)
      expect(() => open(bytes.buffer)).toThrow()
    }
  } finally { listener.close() }
})
