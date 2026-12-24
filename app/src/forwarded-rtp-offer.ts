import { relayOnly, matchesRtpLayout } from '../../src/realtime/rtp-layout.js'
import { observeRtpRelayPair } from './forwarded-rtp-route.js'
import { rtpSenderEncoding } from './forwarded-rtp-sources.js'
import type { RtpEndpointBinding, RtpRelayHandoff } from './forwarded-rtp-handoff.js'
import type { RtpTransformBinding } from './forwarded-rtp-transforms.js'
import type { RtpViewSlot } from './forwarded-rtp-viewer.js'

interface Setup {
  worker: Worker
  binding: RtpEndpointBinding
  signal: AbortSignal
  current(): boolean
  retire(): void
  installed(): Promise<readonly boolean[]>
  authenticate(request: { offer: string; answer: string; proof: string; retired: number }): Promise<boolean>
  handoff?: RtpRelayHandoff
  /** Opt in only on the measured local presentation fixture. */
  localChart?: boolean
}

function chartOffer(sdp: string, slots: readonly RtpViewSlot[]) {
  const sections = sdp.split(/(?=^m=)/m)
  let i = 0
  const result = sections.map((section, n) => {
    if (!n || /^a=inactive\s*$/m.test(section) || /^m=\S+ 0 /.test(section)) return section
    const slot = slots[i++]
    if (!slot?.local || !slot.screen || !slot.video) return section
    return section.replace(/^(a=rtpmap:(\d+) VP8\/90000)\r$/im, '$1\r\na=fmtp:$2 x-google-start-bitrate=1000\r')
  }).join('')
  if (i !== slots.length) throw Error('Unexpected RTP sections')
  return result
}

function bounded<T>(result: Promise<T>, signal: AbortSignal, ms: number) {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(failed, ms)
    function clear() {
      clearTimeout(timer)
      signal.removeEventListener('abort', failed)
    }
    function failed() { clear(); reject(Error('Private call setup interrupted')) }
    signal.addEventListener('abort', failed, { once: true })
    if (signal.aborted) failed()
    result.then(value => { clear(); resolve(value) }, error => { clear(); reject(error) })
  })
}

function waitForSample(signal: AbortSignal, delay: number) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve() }, delay)
    function cancel() { clearTimeout(timer); reject(Error('Relay observation interrupted')) }
    if (signal.aborted) cancel()
    else signal.addEventListener('abort', cancel, { once: true })
  })
}

function waitForPeer(peer: RTCPeerConnection, signal: AbortSignal, stage: 'gather' | 'connect', ms: number) {
  return new Promise<void>((resolve, reject) => {
    const event = stage === 'gather' ? 'icegatheringstatechange' : 'connectionstatechange'
    const timer = setTimeout(failed, ms)
    function clear() {
      clearTimeout(timer)
      peer.removeEventListener(event, check)
      signal.removeEventListener('abort', failed)
    }
    function failed() { clear(); reject(Error('Relay setup interrupted')) }
    function check() {
      if (signal.aborted || ['closed', 'failed', 'disconnected'].includes(peer.connectionState)) return failed()
      if (stage === 'gather' ? peer.iceGatheringState === 'complete' : peer.connectionState === 'connected') {
        clear()
        resolve()
      }
    }
    peer.addEventListener(event, check)
    signal.addEventListener('abort', failed, { once: true })
    check()
  })
}

/** The room owns the peer, worker and lifetime. This operation creates
 * no sources or sinks. The returned offer may travel only over the
 * approved private control route. Applying an answer completes only
 * after the current transport proves its selected relay pair. */
export async function prepareRtpOffer(peer: RTCPeerConnection, approved: readonly RtpViewSlot[], setup: Setup) {
  const { binding, signal, handoff, worker } = setup
  const digest = binding.digest
  const links: RTCRtpTransceiver[] = []
  const transforms: RTCRtpScriptTransform[] = []
  const slots = approved.map(s => Object.freeze({ ...s }))
  const retired = handoff?.retiredCount ?? 0
  let failed = false
  const cancel = () => {
    if (failed) return
    failed = true
    peer.ontrack = null
    try { peer.close() } finally { setup.retire() }
  }
  const check = () => {
    const config = peer.getConfiguration()
    if (failed || signal.aborted || digest !== binding.digest || !setup.current() ||
        config.bundlePolicy !== 'max-bundle' || config.iceTransportPolicy !== 'relay' ||
        peer.connectionState === 'closed' || peer.connectionState === 'failed')
      throw Error('Unavailable private relay peer')
  }
  function attached() {
    const all = peer.getTransceivers()
    if (all.length !== retired + slots.length || links.some((link, index) =>
      all[retired + index] !== link || link.sender.track ||
      link.direction !== (slots[index].local ? 'sendonly' : 'recvonly') ||
      (slots[index].local ? link.sender : link.receiver).transform !== transforms[index]))
      throw Error('Changed RTP bindings')
  }
  try {
    check()
    if (!/^[0-9a-f]{64}$/.test(digest) || slots.length < 2 || slots.length > 68 ||
        new Set(slots.map(s => s.id)).size !== slots.length || !slots.some(s => s.local) || !slots.some(s => !s.local) ||
        slots.some(s => !/^[0-9a-f]{32}$/.test(s.id)) || peer.signalingState !== 'stable' ||
        peer.getTransceivers().length !== retired) throw Error('Invalid approved media slots')
    handoff?.begin(peer, binding)
    if (typeof RTCRtpScriptTransform !== 'function' || !('transform' in RTCRtpSender.prototype) ||
        !('transform' in RTCRtpReceiver.prototype)) throw Error('Encoded transforms unavailable')
    const positions = new Map<RTCRtpTransceiver, number>()
    peer.ontrack = ({ transceiver, track }) => {
      const index = positions.get(transceiver)
      if (index === undefined || slots[index].local || !transceiver.receiver.transform ||
          transceiver.receiver.track !== track || track.kind !== (slots[index].video ? 'video' : 'audio')) cancel()
    }
    for (const [index, slot] of slots.entries()) {
      const kind = slot.video ? 'video' : 'audio'
      const codecs = RTCRtpSender.getCapabilities(kind)?.codecs.filter(c =>
        c.mimeType.toLowerCase() === (slot.video ? 'video/vp8' : 'audio/opus'))
      if (!codecs?.length) throw Error('Missing approved codec')
      const link = peer.addTransceiver(kind, slot.local
        ? { direction: 'sendonly', sendEncodings: [rtpSenderEncoding(slot)] } : { direction: 'recvonly' })
      links.push(link)
      positions.set(link, index)
      link.setCodecPreferences(codecs)
      const endpoint = slot.local ? link.sender : link.receiver
      const target: RtpTransformBinding = { index, sending: slot.local, digest, publication: slot.id }
      const transform = new RTCRtpScriptTransform(worker, target)
      transforms.push(transform)
      endpoint.transform = transform
    }
    const deadline = performance.now() + 5000
    for (;;) {
      check()
      const ready = await bounded(setup.installed(), signal, deadline - performance.now())
      check()
      if (performance.now() > deadline || ready.length !== slots.length) throw Error('Missing media transforms')
      if (ready.every(value => value === true)) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    attached()
    const { sdp } = await peer.createOffer()
    check()
    if (!sdp) throw Error('No relay offer')
    await peer.setLocalDescription({ type: 'offer', sdp: setup.localChart ? chartOffer(sdp, slots) : sdp })
    await waitForPeer(peer, signal, 'gather', 8000)
    check()
    attached()
    const local = peer.localDescription
    if (!local || local.type !== 'offer' || !relayOnly(local.sdp)) throw Error('No relay candidate')
    const offer = local.sdp
    let used = false
    return Object.freeze({
      offer: Object.freeze({ type: 'offer' as const, sdp: offer }),
      links: Object.freeze(links),
      async apply(answer: RTCSessionDescriptionInit, proof: string) {
        try {
          check()
          const sdp = answer.sdp
          if (used || answer.type !== 'answer' || !sdp || !relayOnly(sdp) ||
              !matchesRtpLayout(slots, offer, sdp, retired) || peer.localDescription?.sdp !== offer)
            throw Error('Unexpected relay answer')
          used = true
          if (await bounded(setup.authenticate({ offer, answer: sdp, proof, retired }), signal, 10_000) !== true)
            throw Error('Operator proof required')
          check()
          attached()
          if (peer.localDescription?.sdp !== offer || peer.signalingState !== 'have-local-offer')
            throw Error('Superseded relay offer')
          handoff?.check(offer, sdp, links)
          // Bound the whole connection check, including a stalled stats callback.
          // A retained peer can already be connected before the listener is added.
          const until = performance.now() + 10_000
          const remaining = () => {
            check()
            const ms = until - performance.now()
            if (ms <= 0) throw Error('Relay setup timed out')
            return ms
          }
          await bounded(peer.setRemoteDescription({ type: 'answer', sdp }), signal, 10_000)
          attached()
          await waitForPeer(peer, signal, 'connect', remaining())
          // Keep sources off until the same selected relay pair actually
          // succeeds. Retry only a complete in-progress report, within
          // the existing setup deadline. Never carry a result across peers.
          let selection: string | undefined
          const delays = [20, 40, 80, 100]
          for (let sample = 0; ; sample++) {
            const timeout = remaining()
            const stats = await bounded(peer.getStats(), signal, timeout)
            remaining()
            attached()
            if (peer.connectionState !== 'connected' || (peer.signalingState as RTCSignalingState) !== 'stable' ||
                links.some(link => link.direction !== link.currentDirection)) throw Error('Inactive relay slots')
            const route = observeRtpRelayPair(stats)
            if (selection !== undefined && selection !== route.selection)
              throw Error('Changed selected RTP route')
            if (route.confirmed) {
              handoff?.finish()
              return sample
            }
            selection = route.selection
            if (sample >= delays.length) throw Error('Unverified selected RTP route (pair state)')
            await waitForSample(signal, Math.min(delays[sample], remaining()))
          }
        } catch (error) { cancel(); throw error }
      },
    })
  } catch (error) { cancel(); throw error }
}
