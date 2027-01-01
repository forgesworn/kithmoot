import { gatheredNothing } from '../../src/ice-gathering.js'
import { localUfrag } from '../../src/node-call-rotation.js'
import { gainsRelay } from './ice-resolve.js'

/** A saved server gets the first attempt on each pair. Only a pair whose
 * offer and answer have crossed but still cannot connect may ask for the
 * room's relay. A slow signalling path is no reason to contact a new host. */
export class SavedRelayFallback {
  readonly #waiting = new WeakSet<RTCPeerConnection>()
  readonly #using = new WeakSet<RTCPeerConnection>()
  #servers: RTCIceServer[] = []
  // The room's servers each connection holds, to tell a relay that is new
  // to it from a renewed login.
  readonly #held = new WeakMap<RTCPeerConnection, RTCIceServer[]>()
  // A crossed offer can replace the transport just as it switches. Give
  // that replacement the same login without trying the failed route again.
  readonly #devices = new WeakMap<RTCPeerConnection, string>()
  readonly #switched = new Set<string>()
  #join?: string
  #permission: 'unchecked' | 'asking' | 'allowed' | 'declined' | 'unnamed' = 'unchecked'

  /** `apply` returns false when it left the connection as it was. `gained`
   * is told the device whose connection has just taken a room relay it did
   * not hold, and no other. The device's own standby is not one. */
  constructor(
    private readonly request: (join: string) => Promise<boolean | 'unnamed'>,
    private readonly apply: (pc: RTCPeerConnection, servers: RTCIceServer[]) => boolean | void,
    private readonly connections: () => Iterable<RTCPeerConnection>,
    private readonly tryStandby?: (pc: RTCPeerConnection) => boolean,
    private readonly gained?: (device: string) => void,
  ) {}

  // A caller can send an offer while the recipient is still reading chat.
  // That connection can already be stalled when the recipient presses Join.
  setJoin(join?: string): void {
    if (join === this.#join) return
    this.#join = join
    this.#switched.clear()
    this.#permission = 'unchecked'
    for (const pc of this.connections()) {
      if (pc.signalingState === 'closed') continue
      if (this.#using.delete(pc)) {
        this.apply(pc, [])
        this.#held.delete(pc)
        this.watch(pc, this.#devices.get(pc))
      }
      if (this.#waiting.has(pc)) this.#consider(pc)
    }
  }

  forPeer(join?: string, device?: string): RTCIceServer[] | undefined {
    this.setJoin(join)
    return this.#permission === 'allowed' && device && this.#switched.has(device) && this.#servers.length ? this.#servers : undefined
  }

  #consider(pc: RTCPeerConnection): void {
    const join = this.#join
    if (!join || pc.signalingState === 'closed' || pc.connectionState === 'connected') return
    // A saved standby has priority even if another pair has already
    // obtained a room login. Its restart may take time to negotiate.
    if (this.tryStandby) {
      const before = localUfrag(pc)
      if (this.tryStandby(pc)) {
        this.#waiting.delete(pc)
        this.#watchAttempt(pc, before)
        return
      }
    }
    if (this.#permission === 'allowed') { this.#install(pc); return }
    if (this.#permission !== 'unchecked') return
    this.#permission = 'asking'
    void this.request(join).catch(() => false).then(answer => {
      if (this.#join !== join) return
      this.#permission = answer === 'unnamed' ? 'unnamed' : answer ? 'allowed' : 'declined'
      if (answer === true) for (const peer of this.connections()) this.#install(peer)
    })
  }

  watch(pc: RTCPeerConnection, device?: string, switched = false): void {
    if (device) this.#devices.set(pc, device)
    if (switched) { this.#using.add(pc); this.#held.set(pc, this.#servers); return }
    this.#watchAttempt(pc)
  }

  #watchAttempt(pc: RTCPeerConnection, previous?: string): void {
    let timer: ReturnType<typeof setTimeout> | undefined
    const stop = () => {
      clearTimeout(timer)
      pc.removeEventListener('connectionstatechange', check)
      pc.removeEventListener('signalingstatechange', check)
      pc.removeEventListener('icegatheringstatechange', check)
    }
    const check = () => {
      if (pc.signalingState === 'closed' || pc.connectionState === 'connected') { stop(); return }
      if (pc.signalingState !== 'stable' || !pc.currentLocalDescription || !pc.currentRemoteDescription) return
      // A completed, empty *primary* round can still be visible while
      // the standby offer is being made. Wait for its own answer and
      // give the standby a full attempt before asking for a room relay.
      if (previous && (!localUfrag(pc) || localUfrag(pc) === previous)) return
      const empty = !previous && gatheredNothing(pc)
      if (!empty && timer !== undefined) return
      clearTimeout(timer)
      timer = setTimeout(() => {
        timer = undefined
        if (pc.signalingState === 'closed' || pc.connectionState === 'connected') { stop(); return }
        if (pc.signalingState !== 'stable' || !pc.currentLocalDescription || !pc.currentRemoteDescription) return
        stop()
        this.#waiting.add(pc)
        this.#consider(pc)
      }, empty ? 0 : 3000)
    }
    pc.addEventListener('connectionstatechange', check)
    pc.addEventListener('signalingstatechange', check)
    pc.addEventListener('icegatheringstatechange', check)
    check()
  }

  /** A host began sharing after the first attempt found no relay.
   * Ask only for pairs still waiting. Repeated announcements cannot
   * reopen the question after an explicit refusal. A pair that gave up
   * has no connection to ask for: its next attempt asks, and the answer
   * says the caller may start that attempt now. */
  offerArrived(join: string): boolean {
    if (this.#join !== join) return false
    if (this.#permission !== 'unnamed' && (this.#permission !== 'allowed' || this.#servers.length)) return false
    this.#permission = 'unchecked'
    for (const pc of this.connections()) {
      if (!this.#waiting.has(pc) || pc.connectionState === 'connected' || pc.signalingState === 'closed') continue
      this.#consider(pc)
      return false
    }
    return true
  }

  /** Called only by this room's broker on a new login, renewal or expiry. */
  update(servers: RTCIceServer[]): void {
    this.#servers = servers
    if (this.#permission === 'allowed') for (const pc of this.connections()) this.#install(pc)
  }

  #install(pc: RTCPeerConnection): void {
    if (pc.signalingState === 'closed') return
    if (!this.#using.has(pc)) {
      if (!this.#waiting.has(pc)) return
      if (pc.connectionState === 'connected') { this.#waiting.delete(pc); return }
      if (!this.#servers.length) return
      this.#waiting.delete(pc)
      this.#using.add(pc)
      const device = this.#devices.get(pc)
      if (device) this.#switched.add(device)
    }
    if (this.apply(pc, this.#servers) === false) return
    const before = this.#held.get(pc) ?? []
    this.#held.set(pc, this.#servers)
    const device = this.#devices.get(pc)
    if (device && gainsRelay(before, this.#servers)) this.gained?.(device)
  }
}
