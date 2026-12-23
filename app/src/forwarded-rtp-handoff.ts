import { relayOnly } from './forwarded-rtp-call.js'

/** Local-only facts copied from an admitted call. Never send to the operator. */
export interface RtpEndpointBinding {
  readonly nodeId: string
  readonly call: string
  readonly epoch: number
  readonly device: string
  readonly join: string
  readonly operator: string
  readonly serial: number
  readonly digest: string
  readonly label: string
}

function endpoint(sdp: string | undefined) {
  if (!sdp || !relayOnly(sdp)) throw Error('Missing relay description')
  const lines = sdp.split(/\r?\n/)
  const fields = (name: string) => [...new Set(lines.filter(v => v.startsWith(name)))]
  const groups = lines.filter(v => v.startsWith('a=group:BUNDLE '))
  const mids = lines.filter(v => v.startsWith('a=mid:')).map(v => v.slice(6))
  if (groups.length !== 1 || !mids.length || new Set(mids).size !== mids.length ||
      groups[0].trim().split(/\s+/).slice(1).join(' ') !== mids.join(' '))
    throw Error('Expected a single ordered bundle')
  const certificates = fields('a=fingerprint:').map(v => v.toLowerCase())
  const ice = fields('a=ice-ufrag:')
  const pwd = fields('a=ice-pwd:')
  if (certificates.length !== 1 || ice.length !== 1 || pwd.length !== 1) throw Error('Expected one bundled relay')
  return [certificates[0], ice[0], pwd[0]].join('\n')
}

/** Keep a live node transport, never an old encoder, decoder or publication.
 * Only use after revoking the old group and disconnecting all display and
 * playout sinks. The next call owner still verifies the signed SDP itself.
 * Keep the window short and bound the number of inactive media sections. */
export class RtpRelayHandoff {
  #state: 'idle' | 'detaching' | 'empty' | 'offering' | 'checked' | 'closed' = 'idle'
  #previous: RtpEndpointBinding
  #local = ''
  #remote = ''
  #timer?: ReturnType<typeof setTimeout>
  #until = 0
  #old = new Map<string, RTCRtpTransceiver>()

  constructor(private readonly peer: RTCPeerConnection, binding: RtpEndpointBinding,
      private readonly signal: AbortSignal, private readonly expire: () => void) {
    this.#previous = { ...binding }
    signal.throwIfAborted()
    signal.addEventListener('abort', this.#cancel, { once: true })
  }

  #cancel = () => {
    clearTimeout(this.#timer)
    this.#local = this.#remote = ''
    this.#old.clear()
    this.#state = 'closed'
    this.signal.removeEventListener('abort', this.#cancel)
  }

  #reject = (): never => {
    if (this.#state !== 'closed') {
      this.#cancel()
      this.expire()
    }
    throw Error('Relay handoff unavailable')
  }

  #guard(expected: typeof this.state) {
    if (this.#state !== expected || this.signal.aborted || this.peer.connectionState !== 'connected' ||
        this.peer.getConfiguration().iceTransportPolicy !== 'relay' ||
        this.peer.getConfiguration().bundlePolicy !== 'max-bundle' ||
        (this.#until && performance.now() >= this.#until)) this.#reject()
  }

  get state() { return this.#state }
  get retiredCount() { return this.#old.size }

  async detach() {
    this.#guard('idle')
    const peer = this.peer
    this.#state = 'detaching'
    this.#until = performance.now() + 2500
    this.#timer = setTimeout(() => { this.#cancel(); this.expire() }, 2500)
    try {
      if (peer.signalingState !== 'stable') throw Error()
      this.#local = endpoint(peer.localDescription?.sdp)
      this.#remote = endpoint(peer.remoteDescription?.sdp)
      const old = peer.getTransceivers()
      if (!old.length || old.length > 136) throw Error()
      peer.ontrack = null
      await Promise.all(old.map(async t => {
        if (!t.mid || this.#old.has(t.mid)) throw Error()
        this.#old.set(t.mid, t)
        t.sender.track?.stop()
        t.receiver.track.stop()
        await t.sender.replaceTrack(null)
        t.direction = 'inactive'
      }))
      if (old.some(t => t.sender.track || t.receiver.track.readyState !== 'ended')) throw Error()
    } catch { return this.#reject() }
    this.#guard('detaching')
    this.#state = 'empty'
  }

  begin(peer: RTCPeerConnection, next: RtpEndpointBinding) {
    this.#guard('empty')
    const old = this.#previous
    if (peer !== this.peer || peer.signalingState !== 'stable' || next.nodeId !== old.nodeId ||
        next.operator !== old.operator || next.device !== old.device || next.join !== old.join ||
        next.call !== old.call || next.epoch !== old.epoch || !(next.serial > old.serial) ||
        next.digest === old.digest || next.label === old.label) this.#reject()
    if (!Number.isSafeInteger(next.serial) || !next.label || !next.digest) this.#reject()
    this.#state = 'offering'
  }

  /** Enforce new MIDs in addition to fresh cipher handles. All preceding
   * sections must be explicitly inactive on both sides of the exchange. */
  check(offer: string, answer: string, media: readonly RTCRtpTransceiver[]) {
    this.#guard('offering')
    try {
      if (!media.length || media.length > 68 || endpoint(offer) !== this.#local || endpoint(answer) !== this.#remote) throw Error()
      const fresh = new Map<string, RTCRtpTransceiver>()
      for (const t of media) {
        if (!t.mid || this.#old.has(t.mid) || fresh.has(t.mid) || t.sender.track ||
            !['sendonly', 'recvonly'].includes(t.direction)) throw Error()
        fresh.set(t.mid, t)
      }
      for (const remote of [false, true]) {
        const sdp = remote ? answer : offer
        const pending = new Map([...this.#old, ...fresh])
        for (const part of sdp.split(/(?=^m=)/m).slice(1)) {
          const mids = [...part.matchAll(/^a=mid:(\S+)[ \t]*\r?$/gm)]
          const roles = [...part.matchAll(/^a=(sendrecv|inactive|sendonly|recvonly)[ \t]*\r?$/gm)]
          if (mids.length !== 1 || roles.length !== 1) throw Error()
          const mid = mids[0][1]
          const t = pending.get(mid)
          if (!t || !part.startsWith('m=' + t.receiver.track.kind + ' ')) throw Error()
          if (this.#old.has(mid)) {
            if (t.direction !== 'inactive' || t.sender.track || t.receiver.track.readyState !== 'ended' ||
                roles[0][1] !== 'inactive') throw Error()
          } else {
            const inverse = t.direction === 'sendonly' ? 'recvonly' : 'sendonly'
            if (/^m=\S+ 0 /.test(part) || roles[0][1] !== (remote ? inverse : t.direction)) throw Error()
          }
          pending.delete(mid)
        }
        if (pending.size) throw Error()
      }
    } catch { this.#reject() }
    this.#state = 'checked'
  }

  finish() {
    this.#guard('checked')
    if (this.peer.signalingState !== 'stable') this.#reject()
    this.#cancel()
  }
}
