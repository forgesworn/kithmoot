// Loopback-only Spry and an isolated operator process for generated WebRTC
// trials. Neither inherits the application environment or the fixture keys.
import { strict as assert } from 'node:assert'
import { execFile, fork, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { isAbsolute } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'

export function rtpLab({ binary, children, maxWait, split }) {
  assert(isAbsolute(binary), 'Set E2E_SPRY_RELAY_BINARY to the local spry-turn executable')
  const host = '127.0.0.1'
  const hex = n => randomBytes(n).toString('hex')
  function child(exe, args, env) {
    const proc = spawn(exe, args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
    const closed = once(proc, 'close')
    children.push(async () => {
      proc.stdin.end()
      if (exe === process.execPath) proc.kill('SIGTERM')
      const kill = setTimeout(() => proc.kill('SIGKILL'), 3000)
      try { await closed } finally { clearTimeout(kill) }
    })
    return proc
  }
  async function spry() {
    const env = { SPRY_TURN_SECRET: hex(32) }
    const proc = child(binary, ['serve', '--listen', host + ':' + (split?.turn ?? 0), '--allow-loopback-peers', '--exit-on-stdin-close',
      '--realm', 'rtp.test'], env)
    const [line] = await once(createInterface({ input: proc.stderr }), 'line', { signal: AbortSignal.timeout(6000) })
    const port = /ready \(UDP\/TCP 127\.0\.0\.1:(\d+)\)/.exec(String(line))?.[1]
    assert(port, 'Local Spry did not start')
    const issue = promisify(execFile)
    return async (label, tcp = false, ttl = 300, forward) => ({
      urls: 'turn:' + host + ':' + (tcp && forward ? forward : port) + '?transport=' + (tcp ? 'tcp' : 'udp'),
      ...JSON.parse((await issue(binary, ['credential', '--ttl', String(ttl), '--label', label], { env, encoding: 'utf8' })).stdout),
    })
  }
  // The operator has its own event loop and no inherited application environment.
  // Only test control uses IPC. Media stays on the relay-only WebRTC transports.
  function startOperator(workers = 0, micPacketMs = 20, trace = false, carry = false, product = false) {
    const proc = fork(new URL(product ? './rtp-stage.product.mjs' : './rtp-stage.operator.mjs', import.meta.url), [String(workers), String(micPacketMs), trace ? 'trace' : '', carry ? 'carry' : ''], { env: {}, execArgv: [] })
    const closed = once(proc, 'exit')
    let sequence = 0
    const pending = new Map()
    let final
    proc.on('message', ({ id, result, error, trace }) => {
      if (trace) { final = trace; return }
      const done = pending.get(id)
      if (done) done(result, error)
    })
    proc.on('disconnect', () => {
      for (const done of pending.values()) done(null, 'Operator disconnected')
    })
    function command(method, arg) {
      return new Promise((resolve, reject) => {
        assert(proc.connected, 'Operator unavailable')
        const id = ++sequence
        const timer = setTimeout(() => done(null, 'Operator timed out'), maxWait)
        function done(result, error) {
          clearTimeout(timer)
          pending.delete(id)
          if (error) reject(Error(method + ' failed. ' + error))
          else resolve(result)
        }
        pending.set(id, done)
        proc.send({ id, method, arg }, err => { if (err) done(null, err.message) })
      })
    }
    children.push(async () => {
      const timeout = setTimeout(() => proc.kill('SIGKILL'), 4000)
      try {
        await command('close')
      } finally {
        if (proc.connected) proc.disconnect()
        const [code] = await closed
        clearTimeout(timeout)
        assert.equal(code, 0)
      }
    })
    // A stopped forwarder can no longer answer. Keep its last report.
    return Object.assign(command, { finalTrace: () => final })
  }

  return { spry, startOperator }
}
