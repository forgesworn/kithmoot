import type { NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import type { ParticipantIdentity } from '../../src/identity.js'
import { nodeTurnCredentials, type NodeClientOptions, type NodeDeviceAccess } from '../../src/kithmoot-node.js'

/** UDP carries speech best. TLS on 443 passes where little else does. */
const rank = (url: string) => url.endsWith('transport=udp') ? 0 : /^turns:.*:443\?/.test(url) ? 1 : url.startsWith('turns:') ? 2 : 3

/** Find which of the node's own relay addresses this network lets through,
 * before asking for a place in a call. An audience has one connection per
 * device, so a wrong guess there would cost everybody a new round.
 *
 * Each address gets a head start on the next. Only the room's signed addresses
 * are tried, and the browser may not gather any other kind of candidate. */
export async function findRtpRoute(record: NodeRoomRecord, identity: ParticipantIdentity, access: () => Promise<NodeDeviceAccess>,
    options: NodeClientOptions & { signal: AbortSignal; PeerConnection?: typeof RTCPeerConnection; headStartMs?: number; timeoutMs?: number }): Promise<string> {
  const { signal, headStartMs = 700, timeoutMs = 8000, PeerConnection = RTCPeerConnection, ...client } = options
  const current = await access()
  signal.throwIfAborted()
  if (current.state !== 'active') throw Error('No access to the room\'s relay')
  const login = await nodeTurnCredentials(record, current, identity, { ...client, signal })
  signal.throwIfAborted()
  const urls = login.urls.filter(url => record.turnUrls.includes(url)).sort((a, b) => rank(a) - rank(b))
  if (!urls.length) throw Error('The room has no relay')
  return new Promise<string>((resolve, reject) => {
    const peers = new Set<RTCPeerConnection>(), timers = new Set<ReturnType<typeof setTimeout>>()
    let failed = 0, next = 0, done = false
    const later = (task: () => void, ms: number) => { timers.add(setTimeout(task, ms)) }
    const stop = () => finish()
    function finish(url?: string): void {
      if (done) return
      done = true
      signal.removeEventListener('abort', stop)
      for (const timer of timers) clearTimeout(timer)
      for (const peer of peers) peer.close()
      if (url) resolve(url)
      else reject(Error(signal.aborted ? 'Relay search stopped' : 'No relay can be reached'))
    }
    function attempt(): void {
      const url = urls[next++]
      if (done || !url) return
      const lost = () => { if (++failed === urls.length) finish(); else attempt() }
      let settled = false
      const once = () => { if (!settled) { settled = true; lost() } }
      try {
        const peer = new PeerConnection({ iceTransportPolicy: 'relay', bundlePolicy: 'max-bundle',
          iceServers: [{ urls: [url], username: login.username, credential: login.credential }] })
        peers.add(peer)
        peer.onicecandidate = ({ candidate }) => {
          if (candidate?.type === 'relay') finish(url)
          else if (!candidate) once()
        }
        peer.createDataChannel('')
        peer.createOffer().then(offer => peer.setLocalDescription(offer)).catch(once)
      } catch { once(); return }
      later(attempt, headStartMs)
    }
    signal.addEventListener('abort', stop, { once: true })
    later(finish, timeoutMs)
    attempt()
  })
}
