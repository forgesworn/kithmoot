import { expect, test } from 'vitest'
import { decode, encode } from '@forgesworn/qr'
import { checkPrivatePaste, invitationText, openPrivateReply, privateGroupCodec, readInvitation, readJoinCode, readReply, startPrivateJoin } from './mls-private-transfer.js'
import { safetyWords, safetyWordsHash } from './mls-safety-words.js'
import { invitationQrFrames } from './mls-invitation-qr.js'
import { COPY } from './private-groups/copy.js'
import { composerRefusal } from './private-groups/composer-guard.js'

const host = '11'.repeat(32)
const device = '88'.repeat(32), rendezvous = '99'.repeat(32), leafHome = '77'.repeat(32)
const make = (i: number, n: number) => {
  const persona = (i % 2 === 0 ? '11' : '22').repeat(32)
  const draft = startPrivateJoin({ persona, device, rendezvous, leafHome }, bytes => bytes.fill(i))
  const context = { inviterPersona: host, joinerPersona: persona, joinerDevice: device, joinerRz: rendezvous,
    joinerHome: leafHome, groupHome: leafHome, returnRoute: { type: 'PrivateOob' as const } }
  const original = btoa(String.fromCharCode(...Array.from({ length: Math.min(12288, n) }, (_, j) => (j + 17 * i) & 255)))
  const sealed = btoa(String.fromCharCode(...Array.from({ length: n }, (_, j) => (j + 23 * i + 31) & 255)))
  return { draft, context, original, sealed }
}

test('matches Android paste and QR bytes from one byte through the engine limits', () => {
  const rows: string[] = []
  for (const [i, n] of [1, 2, 3, 287, 288, 289, 4156, 49152].entries()) {
    const { draft, context, original, sealed } = make(i, n)
    const sender = draft.reply(original, context, sealed)
    const codes = [draft.text, invitationText(original), sender.text]
    rows.push(...codes)
    const kinds = ['join-code', 'invitation', 'reply'] as const
    const received: string[] = []
    for (const [index, kind] of kinds.entries()) {
      const text = codes[index]
      const codec = privateGroupCodec(kind === 'reply' ? original : undefined)
      const frames = codec.frames({ kind, text })
      rows.push(...frames)
      const scan = codec.scanner(kind)
      if (frames.length > 1) {
        expect(scan.read(frames.at(-1)!)).toBeUndefined()
        expect(scan.read(frames.at(-1)!)).toBeUndefined()
        expect(scan.received).toBe(1)
        for (const frame of frames.slice(1, -1).reverse()) expect(scan.read(frame)).toBeUndefined()
      }
      const whole = scan.read(frames[0])
      expect(whole).toBe(text)
      received.push(whole!)
      expect(() => scan.read(frames[0])).toThrow()
      for (const sep of ['\n\n', '\r\n\r\n']) {
        expect(checkPrivatePaste(COPY['C-P9-13'] + sep + text, kind, original)).toEqual({ ok: true, text })
      }
      expect(composerRefusal(text)).toBeTruthy()
      expect(composerRefusal('See (' + text + ')')).toBeTruthy()
      expect(composerRefusal(frames[0])).toBeTruthy()
    }
    const inviter = openPrivateReply(received[0], readInvitation(received[1]), context, received[2])
    expect(inviter.raw).toBe(sealed)
    expect(inviter.transcript).toEqual(sender.transcript)
    expect(safetyWords(inviter.transcript)).toEqual(safetyWords(sender.transcript))
    draft.close()
  }
  expect(rows).toHaveLength(290)
  expect(safetyWordsHash(new TextEncoder().encode(rows.join('\n') + '\n'))).toBe('ab288fdf2a24db451e4e193cab5cd510397e5539a9a7b3046ca2c6ca88f5867e')
})

test('requires the same inspected device, private route, home, commitment and original sealed reply', () => {
  const { draft, original, sealed, context } = make(3, 4156)
  const first = draft.reply(original, context, sealed)
  expect(draft.reply(original, context, sealed)).toEqual(first)
  expect(() => draft.reply(original, context, 'YWJj')).toThrow()
  expect(() => draft.reply('YWJj', context, sealed)).toThrow()
  expect(() => draft.reply(original, { ...context, inviterPersona: device }, sealed)).toThrow()
  for (const key of ['joinerPersona', 'joinerDevice', 'joinerRz', 'joinerHome', 'groupHome']) {
    expect(() => openPrivateReply(draft.text, original, { ...context, [key]: '00'.repeat(32) }, first.text)).toThrow()
  }
  expect(() => openPrivateReply(draft.text, original, { ...context, returnRoute: { type: 'LinkMailbox', node: device } }, first.text)).toThrow()
  expect(() => openPrivateReply(make(5, 4156).draft.text, original, context, first.text)).toThrow()
  expect(() => readReply('YWJj', first.text)).toThrow()
  expect(() => readJoinCode(draft.text + '\n')).toThrow()
  draft.close()
  expect(() => draft.reply(original, context, sealed)).toThrow()
})

test('requires one complete payload of the requested kind with the expected invitation', () => {
  const { draft, original, sealed, context } = make(2, 288)
  const { text } = draft.reply(original, context, sealed)
  for (const bad of [text.slice(0, -4), text + text, sealed, draft.text, invitationText(original), text.replace('02'.repeat(32), 'gg'.repeat(32)),
    COPY['C-P9-13'] + '\n\n' + COPY['C-P9-13'] + '\r\n\r\n' + text, 'PG1:reply:' + 'a'.repeat(66000)]) {
    expect(checkPrivatePaste(bad, 'reply', original).ok).toBe(false)
  }
  expect(checkPrivatePaste(text, 'reply').ok).toBe(false)
  expect(checkPrivatePaste(text, 'reply', 'YWJj').ok).toBe(false)
  expect(checkPrivatePaste(text, 'invitation').ok).toBe(false)
  expect(() => readInvitation(invitationText(original).slice(0, -4) + 'YWJj')).toThrow()
  expect(() => privateGroupCodec().scanner('reply')).toThrow()
  expect(() => privateGroupCodec().scanner('home-pass')).toThrow()
})

test('rejects mixed reveals, originals, replies and bare legacy frames and closes failed scans', () => {
  const { draft, original, sealed, context } = make(2, 4156)
  const { text } = draft.reply(original, context, sealed)
  const codec = privateGroupCodec(original)
  const frames = codec.frames({ kind: 'reply', text })
  for (const bad of [frames[1].replace('02'.repeat(32), '01'.repeat(32)), frames[1] + '\n', frames[1].replace(':VMI2:', 'xVMI2:'),
    frames[1].replace(':2:15:', ':2:14:'), invitationQrFrames(sealed, original)[1], invitationQrFrames(original)[0], draft.text]) {
    const scan = codec.scanner('reply')
    scan.read(frames[0])
    expect(() => scan.read(bad)).toThrow()
    expect(scan.received).toBe(0)
    expect(() => scan.read(frames[1])).toThrow()
  }
})

test('reads join and wrapped reply symbols through the camera decoder', () => {
  const { draft, original, sealed, context } = make(2, 4156)
  const { text } = draft.reply(original, context, sealed)
  const frames = privateGroupCodec(original).frames({ kind: 'reply', text })
  for (const code of [draft.text, frames[0], frames.at(-1)!]) {
    const qr = encode(code, { ecc: 'M' })
    const size = (qr.size + 8) * 4
    const pixels = Uint8Array.from({ length: size * size }, (_, i) => {
      const x = Math.floor(i % size / 4) - 4, y = Math.floor(i / size / 4) - 4
      return x >= 0 && y >= 0 && x < qr.size && y < qr.size && qr.modules[y * qr.size + x] ? 0 : 255
    })
    expect(decode({ data: pixels, width: size, height: size })?.text).toBe(code)
  }
})
