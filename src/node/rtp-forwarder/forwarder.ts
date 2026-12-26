import type { RTCPeerConnection as Peer, RTCRtpTransceiver, RtpPacket } from 'werift'
import { GenericNack, MediaStreamTrack, RTCPeerConnection, RtcpTransportLayerFeedback } from 'werift'
import type { SourceBinding } from '../../realtime/adapter.js'
import { RtpOperatorCall } from '../../realtime/rtp-operator.js'
import { NO_STUN_PLACEHOLDER } from '../webrtc.js'
import { Backlog, watchTurns } from './backlog.js'
import { countRounds, Numbers } from './numbers.js'
import { pictureRequests } from './pictures.js'
import { forgetSent } from './resends.js'
import { LostSound } from './sound.js'
import { assertWerift, keepRoute, replaceLogin, type IceConnection, type KeptRoute } from './ice.js'

export interface RelayLogin { url: string; username: string; credential: string }
export interface AudienceRoute {
  digest: string
  operator: string
  expires: number
  sources: readonly (readonly SourceBinding[])[]
}
/** `lost` once a connection that was up has ended. Its person needs a new place. */
export type Selection = 'selected' | 'connecting' | 'refused' | 'lost'
type Port = ReturnType<ReturnType<RtpOperatorCall['prepare']>>
interface Member {
  readonly pc: Peer
  /** What this person has sent that is still to be read here. */
  readonly backlog: Backlog
  kept?: KeptRoute
  /** Sections this connection has already negotiated, in order. */
  layout: readonly string[]
  media: RTCRtpTransceiver[]
  /** For each of those, how it is numbered for this person. */
  numbers: Numbers[]
  port?: Port
  active: boolean
  /** The last page accepted from this person. Its reply can be lost. */
  page?: string
  /** Descriptions are being exchanged. Not a connection anybody can keep. */
  busy: boolean
}
/** Chromium ignores a picture request within 300 ms of the last one it
 * answered, so ask no faster. A request in between is deferred, never lost:
 * the person who made it may have no other way to get a first picture. */
const KEYFRAME_MS = 400
/** Beyond this, what waited here is dropped. Pictures go first: passing them
 * on is most of the work, so that alone usually lets this catch up. Sound is
 * worth hearing a little late, but not seconds late. */
const PICTURE_WAIT_MS = 300
const SOUND_WAIT_MS = 1000
const connectionOf = (pc: Peer) => pc.iceTransports[0]!.connection as unknown as IceConnection
const fingerprint = (sdp: string) => [...new Set([...sdp.matchAll(/^a=fingerprint:(.+?)\s*$/gim)].map(m => m[1]!.toLowerCase()))].sort().join('|')
const username = (sdp: string) => new Set([...sdp.matchAll(/^a=ice-ufrag:(\S+)/gm)].map(m => m[1]))

/** Werift closes the port of every inactive section. Chromium then rejects
 * the whole bundle. Keep sections that were offered inactive in the bundle,
 * with no right to send or receive. Never reopen a rejected section. */
function bundled(pc: Peer, offer: string): string {
  const original = offer.split(/(?=^m=)/m), parts = pc.localDescription!.sdp.split(/(?=^m=)/m)
  if (parts.length !== original.length) throw Error('Unexpected relay answer')
  return parts.map((part, i) => !i || !/^a=inactive\s*$/m.test(part) || !/^a=inactive\s*$/m.test(original[i]!) || /^m=\S+ 0 /.test(original[i]!)
    ? part : part.replace(/^(m=\S+) 0 /, '$1 9 ')).join('')
}

/** Forwards one room's call. Packets arrive encrypted and signed by their
 * sender, and leave with their contents unchanged. This holds no media key, and
 * knows people only as positions. [RtpOperatorCall] decides who may receive what. */
export class RtpForwarder {
  #members: (Member | undefined)[] = []
  /** Positions of the present audience whose connection has ended. */
  readonly #lost = new Set<number>()
  #call?: RtpOperatorCall
  #route?: AudienceRoute
  #stops: (() => void)[] = []
  #keyframes: ((() => void) | undefined)[] = []
  readonly #control = new AbortController()

  readonly #turns = watchTurns(() => { for (const member of this.#members) member?.backlog.turned() })

  constructor() { assertWerift() }

  /** Begin an audience, ending any present one in this turn. Connections in
   * `keep` stay, with nothing to send and nothing remembered from before. */
  start(route: AudienceRoute, keep: readonly number[]): void {
    this.#open()
    this.stop()
    const old = this.#members, used = new Set<number>()
    if (keep.length !== route.sources.length) throw Error('Invalid audience')
    this.#members = keep.map(position => {
      if (position < 0 || used.has(position)) return undefined
      used.add(position)
      return old[position]
    })
    for (const member of old) if (member && !this.#members.includes(member)) this.#drop(member)
    this.#lost.clear()
    const { digest, operator, expires, sources } = route
    this.#route = route
    this.#call = new RtpOperatorCall(operator, { digest, operator, expires }, sources, this.#control.signal, () => this.stop())
  }
  #open(): void { if (this.#control.signal.aborted) throw Error('Forwarder closed') }

  /** End the present audience in this turn, and the connections in `gone`. */
  stop(gone: readonly number[] = []): void {
    const call = this.#call
    this.#call = undefined
    this.#route = undefined
    call?.close()
    for (const stop of this.#stops.splice(0)) stop()
    this.#keyframes = []
    for (const [position, member] of this.#members.entries()) {
      if (!member) continue
      if (member.busy || gone.includes(position)) { this.#drop(member); continue }
      member.port = undefined
      member.active = false
      member.page = undefined
      member.media = []
      member.numbers = []
      for (const t of member.pc.getTransceivers()) {
        // A stopped werift sender still holds its retransmission history.
        // No later audience may be sent a packet from an earlier one.
        t.receiver.stop()
        t.sender.track?.stop()
        t.sender.stop()
        t.sender.replaceRTP({ sequenceNumber: 0, timestamp: 0 } as Parameters<typeof t.sender.replaceRTP>[0])
      }
    }
  }
  close(): void {
    if (this.#control.signal.aborted) return
    this.stop()
    this.#control.abort()
    this.#turns.close()
    for (const member of this.#members.splice(0)) if (member) this.#drop(member)
  }
  renew(digest: string, expires: number): boolean {
    const route = this.#route
    return route?.digest === digest && !!this.#call?.renew({ digest: route.digest, operator: route.operator, expires })
  }
  #drop(member: Member): void {
    const position = this.#members.indexOf(member)
    if (position >= 0) {
      this.#members[position] = undefined
      if (member.port) this.#lost.add(position)
    }
    member.active = false
    member.port = undefined
    member.kept?.release()
    void member.pc.close().catch(() => {})
  }

  /** Any failure closes this position until the next audience. A request for
   * another audience is refused before it can reach anybody's connection. */
  async answer(digest: string, position: number, offer: string, login: RelayLogin): Promise<string> {
    const call = this.#call, route = this.#route
    if (route?.digest !== digest || !call?.live || !route.sources[position]) throw Error('No such audience')
    let member = this.#members[position]
    try {
      if (member?.port) return await this.#restart(member, call, offer, login)
      // A member may have had to build a new connection even though this end
      // kept the old one. Its certificate tells the two apart.
      if (member && fingerprint(offer) !== fingerprint(member.pc.remoteDescription?.sdp ?? '')) {
        this.#drop(member)
        member = undefined
      }
      if (member?.busy) throw Error('Already negotiating')
      const finish = call.prepare(position, route.digest, route.sources[position]![0]!.sender, offer, member?.layout)
      if (!member) {
        member = { pc: this.#connect(login), backlog: new Backlog(), layout: [], media: [], numbers: [], active: false, busy: false }
        this.#members[position] = member
      }
      member.busy = true
      const answer = await this.#negotiate(member, call, position, offer)
      if (this.#call !== call || this.#members[position] !== member) throw Error('Audience replaced')
      member.port = finish(answer)
      member.layout = member.port.layout
      member.busy = false
      this.#connectRoutes(call, member, position)
      return answer
    } catch (error) {
      if (member) this.#drop(member)
      throw error
    }
  }
  #connect(login: RelayLogin): Peer {
    // Without a STUN server werift asks a public one, and without a usable
    // login it ignores the relay-only policy. Allow neither.
    if (!/^turn:[0-9.]+:\d+\?transport=udp$/.test(login.url) || !login.username || !login.credential) throw Error('Missing relay login')
    return new RTCPeerConnection({ iceTransportPolicy: 'relay', bundlePolicy: 'max-bundle', iceUseIpv6: false,
      iceServers: [{ urls: NO_STUN_PLACEHOLDER }, { urls: login.url, username: login.username, credential: login.credential }] })
  }

  async #negotiate(member: Member, call: RtpOperatorCall, position: number, offer: string): Promise<string> {
    const { pc } = member
    await pc.setRemoteDescription({ type: 'offer', sdp: offer })
    if (pc.iceTransports.length !== 1) throw Error('Expected one bundled transport')
    if (!member.kept) {
      member.kept = keepRoute(connectionOf(pc), () => this.#drop(member))
      countRounds(pc.dtlsTransports[0]!)
      connectionOf(pc).onData.subscribe(() => { member.backlog.read(); this.#turns.read() })
      // Werift stops sending for good when its own checks go unanswered for 30
      // seconds, yet goes on answering the other side's. That person would
      // stay connected and never hear anything again.
      pc.iceConnectionStateChange.subscribe(state => { if (state === 'failed') this.#drop(member) })
    }
    const all = pc.getTransceivers(), offered = (t: RTCRtpTransceiver) => t.offerDirection
    member.media = all.filter(t => offered(t) !== 'inactive')
    member.numbers = member.media.map(() => new Numbers())
    for (const t of all) if (offered(t) === 'inactive') {
      // Werift would otherwise reuse this section in a later offer.
      t.usedForSender = true
      t.setDirection('inactive')
    }
    if (member.media.length !== call.slots.length) throw Error('Unexpected media sections')
    for (const [i, t] of member.media.entries()) {
      const slot = call.slots[i]!, direction = slot.owner === position ? 'recvonly' : 'sendonly'
      if (t.kind !== (slot.video ? 'video' : 'audio') || offered(t) !== direction) throw Error('Unexpected media direction')
      t.setDirection(direction)
      if (direction === 'sendonly') await t.sender.replaceTrack(new MediaStreamTrack({ kind: t.kind }))
    }
    await pc.setLocalDescription(await pc.createAnswer())
    return bundled(pc, offer)
  }

  /** A member renewing its relay login. The forwarder takes a new login at
   * the same time, because both last at most five minutes. */
  async #restart(member: Member, call: RtpOperatorCall, offer: string, login: RelayLogin): Promise<string> {
    const { pc } = member, [transport] = pc.iceTransports, connection = connectionOf(pc)
    member.busy = true
    const finish = member.port!.restart(offer), names = username(offer)
    if (pc.signalingState !== 'stable' || pc.iceTransports.length !== 1 || names.size !== 1 || names.has(connection.remoteUsername)
      || fingerprint(offer) !== fingerprint(pc.remoteDescription?.sdp ?? '')) throw Error('Unexpected relay restart')
    const replaced = await replaceLogin(() => transport!.restart(), connection, member.kept!, login)
    await pc.setRemoteDescription({ type: 'offer', sdp: offer })
    await pc.setLocalDescription(await pc.createAnswer())
    replaced()
    const answer = bundled(pc, offer)
    if (this.#call !== call || pc.iceTransports[0] !== transport) throw Error('Audience replaced')
    finish(answer)
    member.busy = false
    // Werift does not check a new generation by itself while DTLS is live.
    // Do not wait: the member needs the answer to take part.
    void transport!.start().catch(() => this.#drop(member))
    return answer
  }

  /** Find other members by position when a packet arrives, so that somebody
   * who connects later in the same audience needs no change here. */
  #connectRoutes(call: RtpOperatorCall, member: Member, position: number): void {
    for (const [i, slot] of call.slots.entries()) {
      const t = member.media[i]!
      if (slot.owner === position) this.#receive(member, position, i, slot.video, t)
    }
    this.#stops.push(pictureRequests(member.media, i => {
      // A new picture costs everybody who watches. Only for what is sent here.
      if (this.#members[position] !== member || !member.port?.allows(call.slots[i]!.id)) return
      this.pictureAsked(i, position)
      this.#keyframes[i]?.()
    }))
  }
  #receive(member: Member, position: number, index: number, video: boolean, t: RTCRtpTransceiver): void {
    let late = false, ssrc: number | undefined, asked = -Infinity, later: ReturnType<typeof setTimeout> | undefined
    const ask = () => {
      later = undefined
      asked = performance.now()
      if (ssrc === undefined) return
      this.pictureAsked(index)
      void t.receiver.sendRtcpPLI(ssrc).catch(() => {})
    }
    if (video) {
      this.#keyframes[index] = () => {
        // Before its first packet there is no picture to ask for. It will
        // begin with a key frame.
        if (ssrc === undefined || later) return
        const wait = asked + KEYFRAME_MS - performance.now()
        if (wait <= 0) ask()
        else later = setTimeout(ask, wait)
      }
      this.#stops.push(() => clearTimeout(later))
    }
    // Only from somebody whose offer says that they can send it again.
    const lost = !video && t.codecs[0]?.rtcpFeedback.some(f => f.type === 'nack' && !f.parameter) ? new LostSound() : undefined
    const receive = (packet: RtpPacket) => {
      ssrc = packet.header.ssrc
      if (this.#members[position] !== member) return
      const again = lost?.arrived(packet.header.sequenceNumber, performance.now())
      if (again?.length) {
        const { rtcpSsrc: senderSsrc, dtlsTransport } = t.receiver
        void dtlsTransport.sendRtcp([new RtcpTransportLayerFeedback({ feedback: new GenericNack({ senderSsrc, mediaSourceSsrc: ssrc, lost: again }) })]).catch(() => {})
      }
      this.relayed(index, packet)
      if (member.backlog.waitedMs > (video ? PICTURE_WAIT_MS : SOUND_WAIT_MS)) { late = true; return }
      // The next pictures build on ones that were dropped.
      if (late) { late = false; this.#keyframes[index]?.() }
      member.port?.forward(index, viewer => {
        const target = this.#members[viewer]
        if (!target?.active) return
        const number = target.numbers[index]!.next(packet.header.sequenceNumber)
        if (number === undefined) return
        // Werift rewrites the header for each receiver. Never share one, and
        // never pass on the sender's header extensions.
        const copy = packet.clone()
        copy.header.extensions = []
        copy.header.extension = false
        copy.header.sequenceNumber = number
        target.media[index]!.sender.track?.writeRtp(copy)
        this.relayed(index, packet, viewer)
      })
    }
    this.#stops.push(t.receiver.track!.onReceiveRtp.subscribe(receive).unSubscribe)
  }

  select(digest: string, position: number, sequence: number, ids: readonly string[]): Selection {
    const call = this.#call, route = this.#route, member = this.#members[position], port = member?.port
    if (route?.digest !== digest || !call?.live || !route.sources[position]) return 'refused'
    if (!member || !port) return this.#lost.has(position) ? 'lost' : 'connecting'
    const page = JSON.stringify([sequence, ids])
    if (member.active && member.page === page) return 'selected'
    const label = route.sources[position]![0]!.sender, first = !member.active
    if (first) {
      if (!this.#proven(member)) return 'connecting'
      if (!port.activate(route.digest, label)) return 'refused'
      member.active = true
    }
    const fresh = call.slots.flatMap(({ id, video }, i) => video && ids.includes(id) && !port.allows(id) ? [i] : [])
    const gone = call.slots.flatMap(({ id, video, screen }, i) => video && !screen && !ids.includes(id) && port.allows(id) ? [i] : [])
    if (!port.select(route.digest, label, sequence, ids)) return 'refused'
    member.page = page
    for (const i of gone) forgetSent(member.media[i]!.sender)
    for (const i of fresh) { member.numbers[i]!.resume(); this.#keyframes[i]?.() }
    // Presentations and their first picture do not wait for a page change. The
    // first choice to come is not always number one: a newer one may overtake it.
    if (first) for (const [i, slot] of call.slots.entries()) if (slot.screen && slot.video && slot.owner !== position) this.#keyframes[i]?.()
    return 'selected'
  }
  /** For measurement only: each packet received, and each copy sent. */
  protected relayed(_slot: number, _packet: RtpPacket, _viewer?: number): void {}
  /** For measurement only: a picture request from a viewer, or to its sender. */
  protected pictureAsked(_slot: number, _viewer?: number): void {}
  /** This position's connection uses a relay at both ends and may send. */
  ready(position: number): boolean {
    const member = this.#members[position]
    return !!member?.port && this.#proven(member)
  }
  counts(position: number): KeptRoute['counts'] | undefined { return this.#members[position]?.kept?.counts }
  /** Both ends of this member's selected pair, and current consent. */
  #proven(member: Member): boolean {
    const { pc } = member, connection = connectionOf(pc), pair = connection.nominated
    return pc.connectionState === 'connected' && !!pair && pair.localCandidate.type === 'relay' && pair.remoteCandidate.type === 'relay' && connection.canSendApplicationData()
  }
}
