import { fork, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { ForwarderCommand } from '../rtp-forwarder/child.js'
import type { RelayLogin } from '../rtp-forwarder/forwarder.js'
import type { ForwarderCall, OpenForwarder } from './calls.js'

const START_MS = 10_000
/** Longer than a relay allocation and a description exchange can take. */
const REPLY_MS = 15_000
/** Removing somebody depends on this one. A process that does not confirm it
 * in time is stopped by force, which ends every route it holds. */
const STOP_MS = 1000
/** Several people renew at once. Reuse one relay login for a few of them, but
 * stay well below the relay's limit for one login. */
const LOGIN_REUSE_MS = 5000
const LOGIN_USES = 3

export interface ForwarderProcessOptions {
  /** A new relay login for this room's forwarder. Throws a NodeRefusal if the
   * relay is busy, before the member's connection has been touched. */
  login(room: string): Promise<RelayLogin>
  start?: () => ChildProcess
  now?: () => number
}
const startChild = (): ChildProcess => fork(fileURLToPath(new URL('../rtp-forwarder/child.js', import.meta.url)), [],
  { env: {}, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'json' })

/** Run each room's forwarder in its own process, so that a fault or a stall
 * in one call reaches no other call and none of the node's own keys. */
export function forwarderProcesses(options: ForwarderProcessOptions): { open: OpenForwarder; close(): void } {
  const running = new Set<ChildProcess>(), now = options.now ?? (() => performance.now())
  const open: OpenForwarder = (room, lost) => new Promise((resolve, reject) => {
    const child = (options.start ?? startChild)()
    running.add(child)
    const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>()
    let serial = 0, ended = false, closing = false
    const starting = setTimeout(() => end(), START_MS)
    function end(): void {
      if (ended) return
      ended = true
      running.delete(child)
      clearTimeout(starting)
      child.kill('SIGKILL')
      for (const { reject: fail, timer } of waiting.values()) { clearTimeout(timer); fail(Error('Forwarder stopped')) }
      waiting.clear()
      reject(Error('Forwarder stopped'))
      if (!closing) lost()
    }
    child.once('exit', end)
    child.once('error', end)
    function call(command: ForwarderCommand, within = REPLY_MS): Promise<unknown> {
      return new Promise((done, fail) => {
        if (ended || closing || !child.connected) { fail(Error('Forwarder stopped')); return }
        const id = ++serial
        waiting.set(id, { resolve: done, reject: fail, timer: setTimeout(end, within) })
        child.send({ id, command }, error => { if (error) end() })
      })
    }
    let login: { value: Promise<RelayLogin>; until: number; uses: number } | undefined
    function relayLogin(): Promise<RelayLogin> {
      if (!login || login.uses >= LOGIN_USES || login.until <= now()) {
        const next = login = { value: options.login(room), until: now() + LOGIN_REUSE_MS, uses: 0 }
        next.value.catch(() => { if (login === next) login = undefined })
      }
      login.uses++
      return login.value
    }
    const forwarder: ForwarderCall = {
      start: async (route, keep) => { await call({ method: 'start', route, keep }) },
      answer: async (position, offer) => {
        const answer = await call({ method: 'answer', position, offer, login: await relayLogin() })
        if (typeof answer !== 'string') throw Error('Invalid forwarder answer')
        return answer
      },
      select: async (position, sequence, ids) => await call({ method: 'select', position, sequence, ids }) === true,
      renew: async expires => await call({ method: 'renew', expires }) === true,
      stop: gone => { void call({ method: 'stop', gone }, STOP_MS).catch(() => {}) },
      close: () => {
        if (ended || closing) return
        void call({ method: 'close' }, STOP_MS).catch(() => {})
        closing = true
        setTimeout(end, STOP_MS).unref()
      },
    }
    child.on('message', (value: { ready?: true; id?: number; result?: unknown; refused?: true }) => {
      if (value.ready) { clearTimeout(starting); resolve(forwarder); return }
      const entry = waiting.get(value.id!)
      if (!entry) return
      waiting.delete(value.id!)
      clearTimeout(entry.timer)
      if (value.refused) entry.reject(Error('Refused by the forwarder'))
      else entry.resolve(value.result)
    })
  })
  return { open, close() { for (const child of running) child.kill('SIGKILL') } }
}
