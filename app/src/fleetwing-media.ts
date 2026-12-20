import { ed25519 } from '@noble/curves/ed25519.js'
import { bytesToHex } from '@noble/hashes/utils'
import { SLOT_KINDS, SLOT_ORDER } from '../../src/peer-slots.js'
import type { FleetwingFactory } from '../../src/fleetwing.js'
import type { TrackRole } from '../../src/types.js'
import { recordFrameProgress } from './fleetwing-progress.js'
import hashes from './vendor/fleetwing/sha256.json'
import wasmUrl from './vendor/fleetwing/forgesworn_sframe_bg.wasm?url'

const random = (length: number) => crypto.getRandomValues(new Uint8Array(length))
function worker() { return new Worker(new URL('./fleetwing.worker.ts', import.meta.url), { type: 'module' }) }

function codecs(kind: 'audio' | 'video') {
  const mime = kind === 'audio' ? 'audio/opus' : 'video/vp8'
  const chosen = RTCRtpReceiver.getCapabilities(kind)?.codecs.filter(codec => codec.mimeType.toLowerCase() === mime)
  if (!chosen?.length) throw Error('Fleetwing needs Opus and VP8')
  return chosen
}

/** Load only for an explicit opt-in. Prove the worker can instantiate the
 * pinned Wasm before asking for a microphone or declaring a call. */
export async function prepareFleetwing(): Promise<WebAssembly.Module> {
  if (typeof RTCRtpScriptTransform !== 'function' || !('transform' in RTCRtpSender.prototype) ||
      !('transform' in RTCRtpReceiver.prototype) || !RTCRtpTransceiver.prototype.setCodecPreferences) {
    throw Error('Encoded media transforms unavailable')
  }
  codecs('audio')
  codecs('video')
  const response = await fetch(wasmUrl, { credentials: 'omit', redirect: 'error' })
  if (!response.ok) throw Error('Fleetwing unavailable')
  const bytes = await response.arrayBuffer()
  const expected = hashes['app/src/vendor/fleetwing/forgesworn_sframe_bg.wasm']
  if (bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))) !== expected) throw Error('Unexpected Fleetwing binary')
  const module = await WebAssembly.compile(bytes)
  const probe = worker()
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Fleetwing unavailable')), 5000)
      probe.onmessage = event => { clearTimeout(timer); if (event.data === 'ready') resolve(); else reject() }
      probe.onerror = () => { clearTimeout(timer); reject() }
      probe.postMessage({ module })
    })
    return module
  } finally { probe.terminate() }
}

export function fleetwingFactory(module: WebAssembly.Module, report: (result: 'failed' | 'received' | 'sent') => void): FleetwingFactory {
  return ({ binding, epoch, local, remote, stop }) => {
    const seeds = {} as Record<TrackRole, Uint8Array>
    let grant = bytesToHex(random(32))
    for (const role of SLOT_ORDER) {
      const seed = seeds[role] = random(32)
      // Independent track ID, base key and signing key for every slot.
      grant += bytesToHex(random(16)) + bytesToHex(random(32)) + bytesToHex(ed25519.getPublicKey(seed))
    }
    const thread = worker()
    const installed = new Map<TrackRole, RTCRtpTransceiver>()
    let incoming: string | undefined
    let closed = false
    function close() {
      if (closed) return
      closed = true
      thread.terminate()
      installed.clear()
    }
    function fail() {
      if (closed) return
      stop()
      close()
      report('failed')
    }
    thread.onerror = fail
    thread.onmessageerror = fail
    thread.onmessage = ({ data }) => {
      if (!closed && data && typeof data === 'object') {
        const slot = installed.get(data.role)
        if (slot) recordFrameProgress(slot.receiver, data.role, data.accepted, data.rejected)
      } else if (data === 'failed') fail()
      else if (!closed && (data === 'received' || data === 'sent')) report(data)
    }
    try { thread.postMessage({ module, seeds, local: { binding, epoch, grant, from: local, to: remote } }) }
    catch (error) { fail(); throw error }
    finally { for (const seed of Object.values(seeds)) seed.fill(0) }
    return {
      grant, close,
      accept(value) {
        if (incoming === value) return
        if (closed || incoming || !/^[0-9a-f]{704}$/.test(value)) {
          fail()
          throw Error('Invalid Fleetwing grant')
        }
        incoming = value
        thread.postMessage({ binding, epoch, grant: value, from: remote, to: local })
      },
      install(role, candidate) {
        const transceiver = candidate as RTCRtpTransceiver
        if (installed.get(role) === transceiver) return
        try {
          if (closed || installed.has(role) || transceiver.receiver.track.kind !== SLOT_KINDS[role] ||
              transceiver.sender.transform || transceiver.receiver.transform) throw Error('Unexpected Fleetwing slot')
          transceiver.setCodecPreferences(codecs(SLOT_KINDS[role]))
          transceiver.sender.transform = new RTCRtpScriptTransform(thread, { role, sending: true })
          transceiver.receiver.transform = new RTCRtpScriptTransform(thread, { role, sending: false })
          if (!transceiver.sender.transform || !transceiver.receiver.transform) throw Error('Fleetwing transform unavailable')
          installed.set(role, transceiver)
        } catch (error) { fail(); throw error }
      },
    }
  }
}
