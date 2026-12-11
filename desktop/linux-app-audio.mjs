import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const pcmFrameBytes = 4
const maximumChunk = 19200
const safeLabel = value => typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 85) : ''
const keyOf = input => JSON.stringify([input.index, input.sink, input.owner, input.serial])
// PipeWire's Pulse server recognises these properties. Both property names
// for fallback and movement are carried for older WirePlumber releases.
const fixedTarget = ['node.dont-reconnect', 'node.dont-fallback', 'node.dont-move',
  'target.dont-fallback', 'target.dont-move'].map(key => `--property=${key}=true`)

function audioName(properties) {
  return safeLabel(properties['application.name']) || safeLabel(properties['application.process.binary'])
}

async function pulseList(type) {
  const { stdout } = await execute('pactl', ['--format=json', 'list', type], { timeout: 1600, maxBuffer: 256 * 1024 })
  const value = JSON.parse(stdout)
  return Array.isArray(value) ? value : []
}

async function inspect(ownPids, list) {
  const [sinks, inputs] = await Promise.all([list('sinks'), list('sink-inputs')])
  const own = new Set(ownPids())
  const monitors = new Map(sinks.map(sink => [sink.index, sink.monitor_source]))
  return inputs.flatMap(input => {
    const props = input.properties ?? {}
    const owner = Number(props['application.process.id'])
    const sink = monitors.get(input.sink)
    const label = audioName(props)
    if (!Number.isSafeInteger(input.index) || input.index < 0 || !Number.isSafeInteger(owner) || owner <= 0 ||
        own.has(owner) || /^kithmoot$/i.test(label) || typeof sink !== 'string' || !sink || !label) return []
    const media = safeLabel(props['media.name'])
    return [{ index: input.index, sink, owner, serial: props['object.serial'] ?? null,
      label: media && media !== label ? `${label} · ${media}` : label }]
  }).sort((left, right) => left.label.localeCompare(right.label)).slice(0, 18)
}

/** A single Pulse stream, selected in the main process. PCM is handed to the
 * caller one chunk at a time. Absence of a monitor never selects system audio. */
export function createLinuxAppAudio({ ownPids, choose, send, list = pulseList, start = spawn }) {
  let capture
  function stop(lease) {
    if (!capture || (lease && lease !== capture.lease)) return
    const previous = capture
    capture = undefined
    previous.process?.kill()
  }
  return {
    stop,
    ack(lease) {
      if (capture?.lease === lease) capture.pending = false
    },
    async open(lease, stillSharing) {
      stop()
      const next = { lease, process: undefined, pending: false, trailing: Buffer.alloc(0) }
      let started = false
      capture = next
      const current = () => capture === next && stillSharing()
      try {
        const options = await inspect(ownPids, list)
        if (!current()) return null
        if (!options.length) throw new Error('Start playing sound in another app, then try again.')
        const selected = await choose(options)
        if (!selected || !current()) return null
        const inputs = await inspect(ownPids, list)
        const match = inputs.find(input => keyOf(input) === keyOf(selected))
        if (!current()) return null
        if (!match) throw new Error('That app stopped playing sound.')
        const running = start('parec', ['--raw', '--format=s16le', '--rate=48000', '--channels=2',
          '--latency-msec=40', '--device=' + match.sink, '--monitor-stream=' + match.index, ...fixedTarget],
        { stdio: ['ignore', 'pipe', 'ignore'] })
        next.process = running
        const ended = () => {
          if (capture !== next) return
          capture = undefined
          send(lease, null)
        }
        running.once('exit', ended)
        running.stdout.on('data', chunk => {
          const pcm = next.trailing.length ? Buffer.concat([next.trailing, chunk]) : chunk
          const whole = pcm.length - pcm.length % pcmFrameBytes
          next.trailing = Buffer.from(pcm.subarray(whole))
          if (!current() || next.pending || whole === 0) return
          next.pending = true
          send(lease, Uint8Array.from(pcm.subarray(Math.max(0, whole - maximumChunk), whole)))
        })
        await new Promise((resolve, reject) => {
          running.once('spawn', resolve)
          running.once('error', reject)
        })
        started = true
        running.on('error', ended)
        return current() ? match.label : null
      } catch (error) {
        if (!current()) return null
        if (error.code === 'ENOENT') throw new Error('App audio needs pactl and parec from the PulseAudio tools package.')
        throw error
      } finally {
        if (capture === next && (!current() || !started)) stop(lease)
      }
    },
  }
}
