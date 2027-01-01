import { callRelayPeerConnection } from '../../src/turn-configuration.js'
import { selectedCallPair } from './call-connection.js'
import { callRelayServers, type CallRelay } from './call-relay.js'
import { relayOnlyIceConfiguration } from './relay-only.js'

export const CALL_RELAY_CHECK_FAILED = 'The relay test did not complete. Check the login, network and server, then try again.'

/** Two temporary relay-only connections exchange test bytes. No capture,
 * room identifiers, persistence, telemetry, raw error text or direct fallback.
 * A pass qualifies this device's data path, not a call or another network. */
export async function checkCallRelay(relay: CallRelay, signal: AbortSignal, timeoutMs = 12_000): Promise<void> {
  const result = await checkCallRelayPath(callRelayServers(relay), signal, timeoutMs)
  if (!result.path) throw new Error(CALL_RELAY_CHECK_FAILED)
}

function hasRelayedPath(stats: RTCStatsReport): boolean {
  const records: Record<string, unknown>[] = []
  stats.forEach(stat => records.push(stat))
  const hasRelayTraffic = (pair: Record<string, unknown>) =>
    typeof pair.bytesReceived === 'number' && pair.bytesReceived > 0 &&
    typeof pair.localCandidateId === 'string' && stats.get(pair.localCandidateId)?.candidateType === 'relay' &&
    typeof pair.remoteCandidateId === 'string' && stats.get(pair.remoteCandidateId)?.candidateType === 'relay'

  // After the echo, libwebrtc can still report a selected pair as unnominated
  // or in progress. The transport's selection and received bytes prove the path.
  const selected = selectedCallPair(records)
  if (selected) return selected.state !== 'failed' && hasRelayTraffic(selected)

  // Fall back to nomination only when the browser provides no selection.
  if (records.some(stat => (stat.type === 'transport' && typeof stat.selectedCandidatePairId === 'string') ||
    (stat.type === 'candidate-pair' && stat.selected === true))) return false
  return records.some(stat => stat.type === 'candidate-pair' && stat.state === 'succeeded' &&
    stat.nominated === true && hasRelayTraffic(stat))
}

export async function checkCallRelayPath(servers: RTCIceServer[], signal: AbortSignal, timeoutMs = 12_000): Promise<{ allocated: boolean; path: boolean }> {
  let allocated = false
  const peers: RTCPeerConnection[] = []
  const channels: RTCDataChannel[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let finished = false
  let rejectStopped: (reason: Error) => void = () => {}
  const stopped = new Promise<never>((_, reject) => { rejectStopped = reject })
  const stop = () => rejectStopped(new Error(CALL_RELAY_CHECK_FAILED))
  try {
    // Put the race handler in place before an already-aborted signal rejects.
    const attempt = async () => {
      if (signal.aborted) throw new Error(CALL_RELAY_CHECK_FAILED)
      const config = relayOnlyIceConfiguration(servers)
      const a = callRelayPeerConnection(config); peers.push(a)
      const b = callRelayPeerConnection(config); peers.push(b)
      const pendingA: RTCIceCandidate[] = [], pendingB: RTCIceCandidate[] = []
      const candidate = (target: RTCPeerConnection, pending: RTCIceCandidate[], value: RTCIceCandidate | null) => {
        if (!value) return
        if (value.type === 'relay') allocated = true
        if (!target.remoteDescription) pending.push(value)
        else void target.addIceCandidate(value).catch(stop)
      }
      a.onicecandidate = event => candidate(b, pendingB, event.candidate)
      b.onicecandidate = event => candidate(a, pendingA, event.candidate)
      const sent = 'kithmoot-relay-check'
      const channel = a.createDataChannel('relay-check'); channels.push(channel)
      const opened = new Promise<void>(resolve => { channel.onopen = () => resolve() })
      b.ondatachannel = event => {
        const remote = event.channel; channels.push(remote)
        remote.onmessage = message => { if (message.data === sent) remote.send(sent) }
      }
      await a.setLocalDescription(await a.createOffer())
      if (signal.aborted || a.signalingState === 'closed') throw new Error()
      await b.setRemoteDescription(a.localDescription!)
      for (const value of pendingB.splice(0)) await b.addIceCandidate(value)
      await b.setLocalDescription(await b.createAnswer())
      if (signal.aborted || b.signalingState === 'closed') throw new Error()
      await a.setRemoteDescription(b.localDescription!)
      for (const value of pendingA.splice(0)) await a.addIceCandidate(value)
      // A working relay pair can exchange data while other candidates are
      // still gathering or timing out. Prove that path without waiting for
      // every network interface to finish its ICE probes.
      await opened
      // Chromium can switch pairs during the first echo. The old pair has
      // bytes but the selected one has none yet. Send again on the live
      // channel and require both current paths to pass in the same round.
      for (const delay of [0, 150, 300]) {
        if (finished || signal.aborted) throw new Error()
        if (delay) await new Promise<void>(resolve => { retry = setTimeout(resolve, delay) })
        if (finished || signal.aborted) throw new Error()
        await new Promise<void>(resolve => {
          channel.onmessage = event => { if (event.data === sent) resolve() }
          channel.send(sent)
        })
        const reports = await Promise.all(peers.map(pc => pc.getStats()))
        if (reports.every(hasRelayedPath)) return
      }
      throw new Error(CALL_RELAY_CHECK_FAILED)
    }
    signal.addEventListener('abort', stop, { once: true })
    timer = setTimeout(stop, timeoutMs)
    await Promise.race([attempt(), stopped])
    return { allocated: true, path: true }
  } catch { return { allocated, path: false } }
  finally {
    finished = true
    clearTimeout(retry)
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
    for (const pc of peers) { pc.onicecandidate = null; pc.close() }
    for (const channel of channels) { channel.onopen = null; channel.onmessage = null; channel.close() }
  }
}
