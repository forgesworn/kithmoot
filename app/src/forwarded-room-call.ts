import type { NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import { localIdentity } from '../../src/identity.js'
import type { NodeDeviceAccess } from '../../src/kithmoot-node.js'
import { nodeCallIdentity, nodeCallKeeper } from '../../src/node-calls.js'
import type { RelayPoolClient } from '../../src/relay-pool.js'
import type { RoomSession } from '../../src/session.js'
import type { SingularRole, TrackRole } from '../../src/types.js'
import { joinRtpCall, type RtpCallState, type RtpMedia } from './forwarded-rtp-engine.js'
import { RtpFrameWorker } from './forwarded-rtp-keys.js'
import { rtpRoomTransport } from './forwarded-rtp-node.js'
import { keepRtpCall, type RtpKeeperState } from './forwarded-rtp-rounds.js'
import { takeTurnsKeeping } from './forwarded-rtp-turns.js'

/** The room's own node, as its open runtime holds it. */
export interface ForwardingNode {
  node: NodeRoomRecord
  relay: RelayPoolClient
  secret: Uint8Array
  access(): Promise<NodeDeviceAccess>
  signal: AbortSignal
  /** The room's key, once this is one of the devices that keep it. */
  authority(): Uint8Array | undefined
}
export interface RoomCallOptions {
  sources(): ReadonlyMap<TrackRole, MediaStreamTrack>
  claims(): Partial<Record<SingularRole, number>>
  /** The room's own policy on who may speak, be seen or present. */
  permits(device: string, participant: string, role: TrackRole): boolean
  onMedia(media: RtpMedia): void
  changed(): void
  /** Check that this browser can protect media, and load what does it. */
  load?(): Promise<WebAssembly.Module>
  worker?(): Worker
  fetcher?: typeof fetch
  PeerConnection?: typeof RTCPeerConnection
}

interface Joined { key: string; control: AbortController; engine?: ReturnType<typeof joinRtpCall>; failed?: string }
interface Kept { call: string; control: AbortController; line: RelayPoolClient; turns?: ReturnType<typeof takeTurnsKeeping>; keeper?: ReturnType<typeof keepRtpCall>; state?: RtpKeeperState }

/** When to warn that nobody is renewing the call. The keeper does so with
 * 110 seconds left. */
const ENDING_MS = 75_000
const MEMBERS_MS = 5000

/** Calls in a room whose node forwards them, for as long as the room is open.
 *
 * It follows what the room says about this device: on a call it takes a place
 * in it, and off the call it lets go. On a device that holds the room's key it
 * also keeps the call, unless another of the owner's devices does. There is no
 * other way for these calls to travel. */
export class ForwardedRoomCalls {
  readonly #media = new Map<MediaStreamTrack, RtpMedia>()
  readonly #off: () => void
  readonly #clock: ReturnType<typeof setInterval>
  #module?: Promise<WebAssembly.Module>
  #operator?: Promise<string>
  #joined?: Joined
  #kept?: Kept
  #state?: RtpCallState
  #hidden: ReadonlySet<string> = new Set()
  /** The latest round that this device has had a place in, on any call here. */
  #taken = 0
  #closed = false

  constructor(private readonly room: RoomSession, private readonly on: ForwardingNode, private readonly options: RoomCallOptions) {
    this.#off = room.onChange(() => this.#follow())
    this.#clock = setInterval(() => this.#follow(), 1000)
    on.signal.addEventListener('abort', () => this.close(), { once: true })
    if (on.signal.aborted) this.close(); else this.#follow()
  }

  /** Before a call is declared, so that nobody joins one they cannot take
   * part in. Throws if this browser cannot protect media. */
  async prepare(): Promise<void> {
    if (this.#closed) throw Error('Room closed')
    await Promise.all([this.#load(), this.#forwarder()])
  }
  #load(): Promise<WebAssembly.Module> {
    const load = this.options.load ?? (async () => (await import('./fleetwing-media.js')).prepareFleetwing())
    const loading = this.#module ??= load()
    loading.catch(() => { if (this.#module === loading) this.#module = undefined })
    return loading
  }
  #net() { return { signal: this.on.signal, ...(this.options.fetcher && { fetcher: this.options.fetcher }) } }
  #forwarder(): Promise<string> {
    const asking = this.#operator ??= nodeCallIdentity(this.on.node, localIdentity(this.on.secret), this.#net()).then(({ operator }) => operator)
    asking.catch(() => { if (this.#operator === asking) this.#operator = undefined })
    return asking
  }
  #ready(onCall: boolean): boolean {
    try { this.room.assertNodeRtpTrial(this.on.node, this.on.relay, onCall); return true } catch { return false }
  }

  #follow(): void {
    if (this.#closed) return
    const { call, callJoin } = this.room, key = call && callJoin ? call.id + callJoin : undefined
    if (this.#joined && this.#joined.key !== key) this.#leave()
    if (key && !this.#joined && this.#ready(true)) this.#join(key)
    const visible = call?.id ?? this.room.calls()[0]?.id, authority = this.on.authority()
    if (this.#kept && (this.#kept.call !== visible || !authority)) this.#stopKeeping()
    if (visible && authority && !this.#kept && this.#ready(false)) this.#keep(visible, authority)
  }

  #join(key: string): void {
    const own: Joined = { key, control: new AbortController() }
    this.#joined = own
    const { room, on, options } = this
    void Promise.all([this.#load(), this.#forwarder()]).then(([module, operator]) => {
      if (this.#joined !== own || own.control.signal.aborted) return
      if (!this.#ready(true)) { this.#joined = undefined; return }
      const engine = own.engine = joinRtpCall(room, on.node, on.relay, on.secret, {
        ...(options.fetcher && { fetcher: options.fetcher }), ...(options.PeerConnection && { PeerConnection: options.PeerConnection }),
        operator, identity: localIdentity(on.secret), access: on.access, signal: own.control.signal, sources: options.sources, claims: options.claims,
        openFrames: failed => new RtpFrameWorker(options.worker?.() ?? new Worker(new URL('./forwarded-rtp.worker.ts', import.meta.url), { type: 'module' }), module, failed),
        onMedia: media => {
          this.#media.set(media.track, media)
          media.signal.addEventListener('abort', () => { if (this.#media.get(media.track) === media) this.#media.delete(media.track) }, { once: true })
          options.onMedia(media)
        },
        onState: state => { this.#taken = Math.max(this.#taken, own.engine?.serial() ?? 0); if (this.#joined === own) { this.#state = state; options.changed() } },
      })
      engine.show({ hidden: this.#hidden })
      // It ended by itself. The next look starts it again.
      engine.signal.addEventListener('abort', () => { if (this.#joined === own) { this.#joined = undefined; this.#state = undefined; options.changed() } }, { once: true })
    }).catch(() => {
      if (this.#joined !== own) return
      own.failed = 'The call could not start. Trying again.'
      options.changed()
      setTimeout(() => { if (this.#joined === own) { this.#joined = undefined; this.#follow() } }, 3000)
    })
  }
  #leave(): void {
    const own = this.#joined
    this.#joined = undefined
    this.#state = undefined
    own?.control.abort()
    // What it was sending is no longer anywhere to be found.
    if (own && !this.room.call && !this.room.closed) void this.room.advertise([], {}).catch(() => {})
    this.options.changed()
  }

  #keep(call: string, authority: Uint8Array): void {
    const { room, on, options } = this, control = new AbortController()
    // Apart from the room's own connection, which may be full.
    const line = rtpRoomTransport(on.node, localIdentity(on.secret))
    const own: Kept = { call, control, line }
    this.#kept = own
    own.turns = takeTurnsKeeping(on.node, line, {
      call, authority, device: room.device, signal: control.signal,
      // Somebody who is on the call goes first, then in order of device. Whoever
      // keeps the call already has a second to say so.
      patience: () => {
        const mine = room.participants().find(v => v.participant === room.participant)?.devices ?? []
        return 1000 + (room.call ? 0 : 1500) + 700 * Math.max(0, [...mine].sort().indexOf(room.device))
      },
      present: device => room.participants().some(v => v.devices.includes(device)),
      onChange: () => options.changed(),
      keep: signal => { void this.#convene(own, authority, signal) },
    })
  }
  async #convene(own: Kept, authority: Uint8Array, signal: AbortSignal): Promise<void> {
    const { room, on, options } = this
    let sequence = 0, members: ReadonlyMap<string, number> = new Map(), asked = -Infinity, asking = false
    const node = nodeCallKeeper(on.node, localIdentity(authority), () => sequence = Math.max(sequence + 1, Date.now()), this.#net())
    const ask = async () => {
      if (asking || signal.aborted || performance.now() - asked < MEMBERS_MS) return
      asking = true
      asked = performance.now()
      try { members = await node.members({ signal }); own.keeper?.refresh() } catch { /* Asked again when somebody is missing. */ } finally { asking = false }
    }
    while (!signal.aborted) {
      try {
        const operator = await this.#forwarder()
        await ask()
        if (signal.aborted) return
        if (!this.#ready(false)) throw Error('Room not ready')
        const keeper = own.keeper = keepRtpCall(room, on.node, on.relay, on.secret, {
          call: own.call, operator, authority, node, signal, line: own.line, permits: options.permits,
          access: device => {
            const until = members.get(device)
            // Let in a moment ago, or renewed, perhaps by another device.
            if (until === undefined || until - Date.now() / 1000 < 120) void ask()
            return until
          },
          local: { device: room.device, deliver: event => this.#joined?.engine?.deliver(event) },
          taken: () => Math.max(this.#taken, this.#joined?.engine?.serial() ?? 0),
          onState: state => {
            own.state = state
            if (state.trouble === 'call-access-changed') void ask()
            options.changed()
          },
        })
        // Whoever is missing may be on their way through the door.
        const look = setInterval(() => { if ([...own.state?.outside.values() ?? []].includes('no-access')) void ask() }, 2000)
        await new Promise<void>(resolve => {
          if (keeper.signal.aborted) return resolve()
          keeper.signal.addEventListener('abort', () => resolve(), { once: true })
        })
        clearInterval(look)
      } catch { /* The room or its node is not there yet. */ }
      own.keeper = undefined
      if (!signal.aborted) await new Promise(resolve => setTimeout(resolve, 1500))
    }
  }
  #stopKeeping(): void {
    const own = this.#kept
    if (!own) return
    this.#kept = undefined
    own.control.abort()
    // Once the others have been told.
    setTimeout(() => own.line.close(), 2000)
  }

  /** A capture started, stopped, was muted or changed. */
  update(): void { this.#joined?.engine?.update() }
  /** The room's policy on who may speak or present changed. */
  refresh(): void { this.#kept?.keeper?.refresh() }
  /** People who are not on the page of pictures that is showing. */
  hide(devices: readonly string[]): void {
    if (devices.length === this.#hidden.size && devices.every(d => this.#hidden.has(d))) return
    this.#hidden = new Set(devices)
    this.#joined?.engine?.show({ hidden: this.#hidden })
  }
  /** What is arriving now, for the display's own checks. */
  media(): Iterable<RtpMedia> { return this.#media.values() }
  peer(): RTCPeerConnection | undefined { return this.#joined?.engine?.peer() }
  /** Everybody whose media this device can open. */
  reached(): string[] {
    const state = this.#state
    return state?.phase === 'connected' ? state.members.filter(device => device !== this.room.device && !state.unheard.includes(device)) : []
  }
  /** What to tell the person, or nothing while all is well. */
  notice(): string {
    const own = this.#joined, state = this.#state
    if (!this.room.call) return ''
    if (own?.failed) return own.failed
    if (!own || !state || state.phase === 'ended' || state.phase === 'finding-route' && !state.trouble) return 'Connecting to the call…'
    if (state.trouble === 'route') return 'This network is not letting the call through. Still trying.'
    if (state.trouble) return 'The call was interrupted. Reconnecting…'
    if (state.phase === 'waiting') {
      const others = this.room.participants().some(v => v.call?.id === this.room.call?.id && v.call!.devices.some(d => d !== this.room.device))
      return !others ? '' : this.#kept ? 'Connecting to the call…' : 'Waiting for the call to open. Somebody who manages this room must have it open.'
    }
    if (state.phase === 'connecting') return 'Connecting to the call…'
    const left = own.engine?.remaining()
    if (left !== undefined && left < ENDING_MS) return `This call ends in about ${Math.max(1, Math.round(left / 1000))} seconds unless somebody who manages this room comes back.`
    if (this.options.sources().has('screen') && !own.engine?.status().sending.includes('screen') && this.#presenting() >= 2)
      return 'Two people are already sharing. Your screen will show when one of them stops.'
    return state.unheard.length ? `Waiting for ${state.unheard.length === 1 ? 'one person' : `${state.unheard.length} people`} to connect.` : ''
  }
  /** How many other devices are showing a screen. */
  #presenting(): number {
    return this.room.participants().flatMap(v => v.tracks).filter(t => t.role === 'screen' && !t.muted && t.device !== this.room.device && this.#state?.members.includes(t.device)).length
  }
  /** For diagnostics. No keys, addresses or identifiers. */
  diagnostics() {
    const keeping = this.#kept?.state
    return { ...this.#joined?.engine?.status(), people: this.#state?.members.length ?? 0, unheard: this.#state?.unheard.length ?? 0,
      ready: this.#ready(true), keeping: this.#kept?.turns?.keeping() ?? false, kept: this.#kept?.turns?.kept() ?? false, ...(keeping && { keeper: { phase: keeping.phase, people: keeping.members.length, outside: [...keeping.outside.values()], trouble: keeping.trouble } }) }
  }
  close(): void {
    if (this.#closed) return
    this.#closed = true
    clearInterval(this.#clock)
    this.#off()
    this.#stopKeeping()
    this.#joined?.control.abort()
    this.#joined = undefined
    this.#state = undefined
    this.#media.clear()
  }
}
