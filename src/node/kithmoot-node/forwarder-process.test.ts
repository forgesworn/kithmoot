import { afterEach, expect, it, vi } from 'vitest'
import { fork } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { forwarderProcesses } from './forwarder-process.js'
import { NodeRefusal } from './refusal.js'

const cleanup: (() => void)[] = []
afterEach(() => { for (const run of cleanup.splice(0).reverse()) run() })
const route = { digest: 'a'.repeat(64), operator: 'b'.repeat(64), expires: 1, sources: [] }

/** A stand-in child. It answers with what it was asked, unless told to stall
 * or fail. The real one needs a relay, and runs in the browser trials. */
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'kithmoot-forwarder-')); cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'child.mjs')
  writeFileSync(path, `process.on('message', ({ id, command }) => {
    if (command.offer === 'crash') process.exit(1)
    if (command.offer === 'refuse') return process.send({ id, refused: true })
    if (command.method === 'stop' && command.gone.includes(9)) return
    if (command.method === 'close') { process.send({ id }); return process.exit(0) }
    process.send({ id, result: ['select', 'renew'].includes(command.method) ? true : JSON.stringify([command, process.env, process.argv.length]) })
  }); process.once('disconnect', () => process.exit(0)); process.send({ ready: true })`)
  let serial = 0, clock = 0
  const login = vi.fn(async (_: string) => ({ url: 'turn:192.0.2.1:3478?transport=udp', username: `user${++serial}`, credential: 'secret' }))
  const children: ReturnType<typeof fork>[] = []
  const processes = forwarderProcesses({ login, now: () => clock, start: () => {
    const child = fork(path, [], { env: {}, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
    children.push(child)
    return child
  } })
  cleanup.push(() => processes.close())
  return { processes, login, children, tick: (ms: number) => { clock += ms } }
}

it('tells the process nothing but positions, labels, descriptions and a relay login', async () => {
  const { processes, login } = fixture(), lost = vi.fn()
  const forwarder = await processes.open('private-room', lost)
  await forwarder.start(route, [-1])
  const [command, environment, args] = JSON.parse(await forwarder.answer(0, 'offer')) as [Record<string, unknown>, Record<string, string>, number]
  expect(command).toEqual({ method: 'answer', position: 0, offer: 'offer', login: { url: 'turn:192.0.2.1:3478?transport=udp', username: 'user1', credential: 'secret' } })
  expect(Object.keys(environment).filter(name => !['NODE_CHANNEL_FD', 'NODE_CHANNEL_SERIALIZATION_MODE', '__CF_USER_TEXT_ENCODING'].includes(name))).toEqual([])
  expect(args).toBe(2)
  expect(login).toHaveBeenCalledExactlyOnceWith('private-room')
  expect(await forwarder.select(0, 1, [])).toBe(true)
  expect(await forwarder.renew(2)).toBe(true)
  forwarder.close()
  await expect(forwarder.answer(0, 'late')).rejects.toThrow('Forwarder stopped')
  expect(lost).not.toHaveBeenCalled()
})

it('shares one relay login between a few members who renew together', async () => {
  const { processes, login, tick } = fixture(), forwarder = await processes.open('room', () => {})
  const user = async () => (JSON.parse(await forwarder.answer(0, 'offer')) as [{ login: { username: string } }])[0].login.username
  expect(await Promise.all([user(), user(), user(), user()])).toEqual(['user1', 'user1', 'user1', 'user2'])
  tick(5000)
  expect(await user()).toBe('user3')
  // A busy relay is reported as it is, and the next attempt asks again.
  tick(5000)
  login.mockRejectedValueOnce(new NodeRefusal(503, 'spry-budget'))
  await expect(user()).rejects.toMatchObject({ code: 'spry-budget' })
  expect(await user()).toBe('user4')
})

it('reports a lost process once and settles everybody who was waiting', async () => {
  const { processes } = fixture(), lost = vi.fn(), forwarder = await processes.open('room', lost)
  await expect(forwarder.answer(0, 'refuse')).rejects.toThrow('Refused by the forwarder')
  expect(lost).not.toHaveBeenCalled()
  await Promise.all(['crash', 'offer'].map(offer => expect(forwarder.answer(0, offer)).rejects.toThrow('Forwarder stopped')))
  await expect(forwarder.renew(2)).rejects.toThrow('Forwarder stopped')
  expect(lost).toHaveBeenCalledOnce()
})

it('ends a process by force if it does not confirm a removal within a second', async () => {
  const { processes, children } = fixture(), lost = vi.fn(), forwarder = await processes.open('room', lost)
  forwarder.stop([1])
  await forwarder.renew(2)
  await new Promise(resolve => setTimeout(resolve, 1100))
  expect(lost).not.toHaveBeenCalled()
  const from = performance.now()
  forwarder.stop([9])
  await expect.poll(() => children[0].signalCode, { timeout: 3000 }).toBe('SIGKILL')
  expect(performance.now() - from).toBeLessThan(2500)
  expect(lost).toHaveBeenCalledOnce()
})
