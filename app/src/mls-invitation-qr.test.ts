import { describe, expect, it } from 'vitest'
import { decode, encode } from '@forgesworn/qr'
import { InvitationQrScan, invitationQrFrames } from './mls-invitation-qr.js'

const abc = 'YWJj', other = 'eHl6'
const sha = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
const value = btoa(String.fromCharCode(...Array.from({ length: 4156 }, (_, i) => i & 255)))
const frames = invitationQrFrames(value, abc)
describe('Admin2 in-person QR exchange', () => {
  it('matches the independent header and bounds canonical base64', () => {
    expect(invitationQrFrames(abc)).toEqual(['VMI2:A:' + sha + ':' + sha + ':1:1:' + abc])
    for (const invalid of ['', 'YQ', 'YR==', '!!!=', 'AAAA\n', 'A'.repeat(16388)]) expect(() => invitationQrFrames(invalid)).toThrow()
    expect(() => invitationQrFrames('A'.repeat(65540), abc)).toThrow()
  })
  it('requires every part, allowing reordered and repeated scans', () => {
    const scan = new InvitationQrScan(abc)
    expect(frames).toHaveLength(15)
    expect(scan.read(frames.at(-1)!)).toBeUndefined()
    expect(scan.read(frames.at(-1)!)).toBeUndefined()
    expect(scan.received).toBe(1)
    for (const frame of frames.slice(1, -1).reverse()) expect(scan.read(frame)).toBeUndefined()
    expect(scan.read(frames[0])).toBe(value)
    expect(scan.received).toBe(0)
    expect(() => scan.read(frames[0])).toThrow()
  })
  it('discards a damaged or unrelated scan and does not reopen it', () => {
    const first = frames[0]
    const wrong = first.slice(0, -1) + (first.endsWith('Z') ? 'Y' : 'Z')
    for (const bad of [wrong, first + '\n', first.replace(':1:15:', ':01:15:'), first.replace(':1:15:', ':1:172:'),
      first.replace(':1:15:', ':2:14:'), first.slice(0, -4), invitationQrFrames(abc)[0],
      invitationQrFrames(value, other)[0], invitationQrFrames(other, abc)[0]]) {
      const scan = new InvitationQrScan(abc)
      scan.read(first)
      expect(() => scan.read(bad)).toThrow()
      expect(scan.received).toBe(0)
      expect(() => scan.read(frames[1])).toThrow()
    }
    const damaged = new InvitationQrScan(abc)
    damaged.read(wrong)
    expect(() => frames.slice(1).forEach(frame => damaged.read(frame))).toThrow()
    expect(() => new InvitationQrScan().read(first)).toThrow()
    expect(() => new InvitationQrScan(other).read(first)).toThrow()
    const closed = new InvitationQrScan(abc)
    closed.read(first)
    closed.close()
    expect(() => closed.read(frames[1])).toThrow()
  })
  it('reads both large and final symbols through the camera decoder', () => {
    for (const text of [frames[0], frames.at(-1)!, invitationQrFrames(abc)[0]]) {
      const qr = encode(text, { ecc: 'M' })
      const size = (qr.size + 8) * 4
      const pixels = Uint8Array.from({ length: size * size }, (_, i) => {
        const x = Math.floor(i % size / 4) - 4, y = Math.floor(i / size / 4) - 4
        return x >= 0 && y >= 0 && x < qr.size && y < qr.size && qr.modules[y * qr.size + x] ? 0 : 255
      })
      expect(decode({ data: pixels, width: size, height: size })?.text).toBe(text)
    }
  })
})
