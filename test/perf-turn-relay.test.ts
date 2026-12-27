import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

// The relay every call in a call gate run shares. A pause here sounds like a fault in all of them.
let relay: ChildProcess | undefined, directory: string | undefined
afterEach(() => {
  relay?.kill('SIGKILL')
  if (directory) rmSync(directory, { recursive: true, force: true })
  relay = directory = undefined
})
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const freePort = () => new Promise<number>(resolve => {
  const probe = createSocket('udp4').bind(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)) })
})
async function start(stats: string): Promise<number> {
  const port = await freePort()
  relay = spawn(process.execPath, ['test/perf-turn-relay.mjs', '--port', String(port), '--stats', stats], { stdio: ['ignore', 'pipe', 'inherit'] })
  await new Promise<void>((resolve, reject) => {
    relay!.stdout!.on('data', chunk => { if (String(chunk).includes('perf turn relay on')) resolve() })
    relay!.once('exit', code => reject(new Error(`the relay exited (${code})`)))
  })
  return port
}
/** How long the relay takes to answer a STUN binding request, or null if it does not within `limit`. */
function answers(port: number, limit = 1_000): Promise<number | null> {
  const request = Buffer.alloc(20)
  request.writeUInt16BE(1); request.writeUInt32BE(0x2112a442, 4); randomBytes(12).copy(request, 8)
  const socket = createSocket('udp4'), sent = performance.now()
  return new Promise(resolve => {
    const done = (value: number | null) => { clearTimeout(timer); socket.close(); resolve(value) }
    const timer = setTimeout(() => done(null), limit)
    socket.once('message', () => done(performance.now() - sent))
    socket.send(request, port, '127.0.0.1')
  })
}

describe('the call gate\'s relay', () => {
  it('keeps forwarding while its stats file cannot be written', async () => {
    directory = mkdtempSync(path.join(tmpdir(), 'perf-relay-'))
    const stuck = path.join(directory, 'stats')
    // Opening a pipe nobody reads blocks the writer for good: the slowest disk there is.
    execFileSync('mkfifo', [stuck])
    const port = await start(stuck)
    expect(await answers(port)).not.toBeNull()
    await wait(2_500) // Past its first write.
    expect(await answers(port)).not.toBeNull()
  }, 20_000)

  it('records when it was held up, and for how long', async () => {
    directory = mkdtempSync(path.join(tmpdir(), 'perf-relay-'))
    const stats = path.join(directory, 'stats.json')
    const port = await start(stats)
    await wait(200)
    const from = Date.now()
    relay!.kill('SIGSTOP')
    await wait(400)
    relay!.kill('SIGCONT')
    expect(await answers(port)).not.toBeNull()
    const ended = new Promise(resolve => relay!.once('exit', resolve))
    relay!.kill('SIGTERM')
    await ended
    const { pauses } = JSON.parse(readFileSync(stats, 'utf8')) as { pauses: { at: number; ms: number }[] }
    const longest = pauses.reduce((a, b) => b.ms > a.ms ? b : a)
    expect(longest.ms).toBeGreaterThanOrEqual(350)
    expect(Math.abs(longest.at - from)).toBeLessThan(300)
  }, 20_000)
})
