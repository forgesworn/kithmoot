// Feasibility check only. Synthetic grants are supplied directly to endpoints.
// No meeting protocol, membership handling or change to the normal call profile.
import { readFileSync } from 'node:fs'
import { hexToBytes } from '@noble/hashes/utils'
import { expect, it } from 'vitest'
import { FrameReceiver, FrameSender, initSync } from '../app/src/vendor/fleetwing/forgesworn_sframe.js'
import { SLOT_KINDS, SLOT_ORDER } from '../src/peer-slots.js'
import { RealtimeForwarder } from '../src/realtime/forwarder.js'
import { FrameOpener, FrameSealer, fragmentPacket, newPublication } from '../src/realtime/wire.js'

initSync({ module: readFileSync('app/src/vendor/fleetwing/forgesworn_sframe_bg.wasm') })
const fresh = (size: number) => crypto.getRandomValues(new Uint8Array(size))

it.each(SLOT_ORDER)('forwards one signed %s frame to 31 independent Fleetwing receivers', role => {
  const publisher = 'a'.repeat(64)
  const publication = newPublication(publisher)
  const track = hexToBytes(publication.id), kid = BigInt('0x' + publication.id.slice(0, 16))
  const key = fresh(32), seed = fresh(32), call = fresh(32)
  const metadata = new TextEncoder().encode('test/forward/' + role)
  const signer = FrameSender.signed(4, kid, key, call, 1n, track, seed)
  seed.fill(0)
  const verificationKey = signer.public_key()
  const kind = SLOT_KINDS[role]
  // Cover both a single audio datagram and a fragmented video keyframe.
  const media = fresh(kind === 'video' ? 24_000 : 80)
  const signed = signer.seal(media, metadata)
  signer.free()

  // The existing SDK envelope transports opaque bytes here. This test does
  // not define how to authenticate the outer timing fields in a group call.
  const room = fresh(32), sealer = new FrameSealer(publication, room)
  const datagrams = fragmentPacket(sealer.seal({ kind, type: 'key', timestampUs: 1,
    durationUs: kind === 'video' ? 66_667 : 20_000, data: signed }).packet)
  sealer.close()
  const router = new RealtimeForwarder(32)
  const delivered: Uint8Array[] = []
  try {
    router.attach(publisher, { send: () => false, close() {} }, [publication.id], [])
    for (let i = 0; i < 31; i++) {
      const opener = new FrameOpener(publication, room, () => 0)
      const receiver = FrameReceiver.signed(4, kid, key, call, 1n, track, verificationKey)
      router.attach(String(i), {
        send(bytes) {
          const frame = opener.push(bytes)
          if (frame) delivered.push(receiver.open(frame.data, metadata))
          return true
        },
        close() { receiver.free(); opener.close() },
      }, [], [publication.id])
    }
    for (const bytes of datagrams) router.receive(publisher, bytes)
    expect(router.snapshot()).toMatchObject({ peers: 32, routes: 1, receivedDatagrams: datagrams.length,
      forwardedDatagrams: 31 * datagrams.length, dropped: 0, rejected: 0 })
    expect(delivered).toHaveLength(31)
    expect(delivered.every(data => Buffer.from(media).equals(data))).toBe(true)
    const nextEpoch = FrameReceiver.signed(4, kid, key, call, 2n, track, verificationKey)
    try { expect(() => nextEpoch.open(signed, metadata)).toThrow() } finally { nextEpoch.free() }
  } finally { router.close(); key.fill(0); room.fill(0) }
})
