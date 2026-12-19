import { afterEach, describe, expect, it, vi } from 'vitest'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { WebSocket } from 'ws'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { meetingServer } from './meeting.mjs'
import { bytesToHex, decrypt, encrypt, now, packFrame, random, read, sign, unpackFrame, validRoster } from '../app/meeting/protocol.mjs'

const hostKey = generateSecretKey(), owner = getPublicKey(hostKey), origin = 'https://room.example'
const device = getPublicKey(generateSecretKey()), room = bytesToHex(random(32))
const open = challenge => ({ op: 'open', room, challenge, revision: 1, end: now() + 120, seats: [{ id: device, speaker: true }] })
const sockets = []
let app, dir
afterEach(() => {
  vi.restoreAllMocks()
  for (const ws of sockets.splice(0)) ws.terminate()
  app?.close()
  app = undefined
  if (dir) rmSync(dir, { recursive: true, force: true })
})
async function fixture(paired) {
  dir = mkdtempSync(join(tmpdir(), 'kithmoot-meeting-test-'))
  for (const file of ['index.html', 'meeting.js', 'meeting.css', 'fleetwing.wasm', 'notices.txt']) writeFileSync(join(dir, file), '')
  app = meetingServer({ owner, origin, paired, directory: pathToFileURL(dir + '/') })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  const address = 'ws://127.0.0.1:' + app.server.address().port + '/call'
  return async function connect() {
    const ws = new WebSocket(address, { origin, headers: { host: 'room.example' } })
    sockets.push(ws)
    const message = async () => JSON.parse((await once(ws, 'message'))[0].toString())
    const hello = await message()
    return { ws, hello, message, send: (sk, msg) => ws.send(JSON.stringify(sign(sk, msg))) }
  }
}
async function start(connect) {
  const host = await connect()
  const current = open(host.hello.challenge)
  host.send(hostKey, current)
  expect(read(await host.message())).toEqual(current)
  return { host, current }
}
describe('Dedicated meetings', () => {
  it('only accepts secure origins or explicit loopback and a distinct paired key', () => {
    expect(() => meetingServer({ owner, origin: 'http://room.example' })).toThrow()
    expect(() => meetingServer({ owner, origin, paired: owner })).toThrow()
  })
  it('pins the host device, hard stop, room, stage size and generation', () => {
    const current = open('test')
    const next = { ...current, revision: 2, op: 'roster' }
    expect(validRoster(next, current)).toBe(true)
    for (const invalid of [{ revision: 1 }, { end: current.end + 1 }, { room: owner }, { seats: [] },
      { seats: [...next.seats, ...next.seats] }, { seats: [{ id: owner, speaker: true }] },
      { seats: [...next.seats, ...Array.from({ length: 5 }, () => ({ id: bytesToHex(random(32)), speaker: true }))] }]) {
      expect(validRoster({ ...next, ...invalid }, current)).toBe(false)
    }
  })
  it('round trips protected metadata and rejects a truncated chunk', () => {
    const frame = { kind: 'audio', type: 'key', timestampUs: 123456789, durationUs: 20000, data: random(55) }
    expect(unpackFrame(packFrame(frame), 'mic')).toEqual(frame)
    expect(() => unpackFrame(new Uint8Array(13), 'mic')).toThrow()
  })
  it('verifies each signed control and restricts its body to its recipient', () => {
    const other = generateSecretKey()
    const msg = { op: 'chat', box: encrypt(hostKey, getPublicKey(other), 'hello') }
    const event = sign(hostKey, msg)
    expect(read(event)).toEqual(msg)
    expect(decrypt(other, owner, msg.box)).toBe('hello')
    expect(() => decrypt(generateSecretKey(), owner, msg.box)).toThrow()
    const received = JSON.parse(JSON.stringify(event))
    received.content += ' '
    expect(() => read(received)).toThrow()
  })
  it('refuses a previous opening on a fresh connection and a knock without the paired proof', async () => {
    const connect = await fixture(getPublicKey(generateSecretKey()))
    const { host, current } = await start(connect)
    const guest = await connect()
    guest.send(generateSecretKey(), { op: 'knock', room, challenge: guest.hello.challenge, box: 'fixture' })
    await once(guest.ws, 'close')
    host.send(hostKey, { op: 'end', room })
    expect(await host.message()).toEqual({ ended: true })
    const replay = await connect()
    expect(replay.hello.room).toBeUndefined()
    replay.send(hostKey, current)
    await once(replay.ws, 'close')
    expect((await connect()).hello.room).toBeUndefined()
  })
  it('cannot publish while waiting or as an admitted listener', async () => {
    const connect = await fixture()
    const { host, current } = await start(connect)
    for (const admit of [false, true]) {
      const guest = await connect(), sk = generateSecretKey()
      guest.send(sk, { op: 'knock', room, challenge: guest.hello.challenge, box: 'fixture' })
      expect(read(await host.message()).op).toBe('knock')
      if (admit) {
        host.send(hostKey, { ...current, op: 'roster', revision: 2, seats: [...current.seats, { id: getPublicKey(sk), speaker: false }] })
        await Promise.all([host.message(), guest.message()])
      }
      const notice = host.message()
      guest.send(sk, { op: 'start', id: bytesToHex(random(16)), source: 'mic', room, revision: admit ? 2 : 1, seq: 1 })
      await once(guest.ws, 'close')
      expect(await notice).toHaveProperty(admit ? 'departed' : 'cancelled')
    }
  })
  it('recognises an authenticated return with a new challenge and closes after loss of host authority', async () => {
    const connect = await fixture()
    const { host, current } = await start(connect)
    host.ws.terminate()
    await once(host.ws, 'close')
    const again = await connect()
    again.send(hostKey, { ...current, op: 'resume', revision: 2, challenge: again.hello.challenge })
    expect(read(await again.message()).op).toBe('resume')
    const later = Date.now() + 46000
    vi.spyOn(Date, 'now').mockReturnValue(later)
    again.send(hostKey, { op: 'beat', room, revision: 2 })
    expect(await again.message()).toEqual({ ended: true })
    expect((await connect()).hello.room).toBeUndefined()
  })
  it('rejects further traffic at the hard deadline even after a recent heartbeat', async () => {
    const connect = await fixture()
    const host = await connect()
    host.send(hostKey, { ...open(host.hello.challenge), end: now() + 5 })
    await host.message()
    const later = Date.now() + 6000
    vi.spyOn(Date, 'now').mockReturnValue(later)
    host.send(hostKey, { op: 'beat', room, revision: 1 })
    expect(await host.message()).toEqual({ ended: true })
    expect((await connect()).hello.room).toBeUndefined()
  })
})
