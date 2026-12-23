// The fixture controller supplies an authorised synthetic audience and
// public track map. Device secrets and per-track keys stay on the page.
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { Relay } from 'nostr-tools/relay'
import { KINDS } from '../src/kinds.js'
import type { TrackRole } from '../src/types.js'
import type { SourceBinding } from '../src/realtime/adapter.js'
import type { Publication } from '../src/realtime/wire.js'
import { ForwardedFleetwing, type ForwardedAudience } from '../app/src/forwarded-fleetwing.js'
import init from '../app/src/vendor/fleetwing/forgesworn_sframe.js'

type Plan = Partial<Record<TrackRole, Publication>>

export class StageGrants {
  private readonly device: string
  private relay?: Relay
  private group?: ForwardedFleetwing
  private approved = new Map<string, Plan>()
  private accepted = 0
  private rejected = 0
  private sent = 0
  private invalidMedia = 0
  private sentMedia = 0
  private receivedMedia = 0

  constructor(private readonly url: string, readonly secret = generateSecretKey()) {
    this.device = getPublicKey(secret)
    const relay = new URL(url)
    if (relay.hostname !== '127.0.0.1' || relay.protocol !== 'ws:') throw Error('Expected the local test relay')
  }

  async listen({ audience, sources }: { audience: ForwardedAudience; sources: SourceBinding[][] }) {
    await init({ module_or_path: '/fleetwing.wasm' })
    const group = this.group = new ForwardedFleetwing(audience, this.device)
    for (const device of sources) for (const source of device) {
      const plan: Plan = this.approved.get(source.sender) ?? {}
      if (!source.audio || !source.video || plan[source.role]) throw Error('Invalid fixture tracks')
      plan[source.role] = source.video
      plan[source.role === 'camera' ? 'mic' : 'screen-audio'] = source.audio
      this.approved.set(source.sender, plan)
    }
    if (this.approved.size !== audience.members.length || audience.members.some(m => !this.approved.has(m.device)))
      throw Error('Invalid fixture audience')
    const relay = this.relay = await Relay.connect(this.url, { enableReconnect: false })
    await new Promise<void>((resolve, reject) => {
      relay.subscribe([{ kinds: [KINDS.SIGNAL_WRAP], '#p': [this.device] }], {
        oneose: resolve,
        onclose: () => reject(Error('Grant subscription closed')),
        onevent: event => {
          if (group.acceptWrapped(event, this.secret, from => this.approved.get(from))) this.accepted++
          else this.rejected++
        },
      })
    })
    return true
  }

  async publish() {
    if (!this.group || !this.relay) throw Error('No grant subscription')
    const events = this.group.wrapGrants(this.approved.get(this.device)!, this.secret)
    await Promise.all([...events.values()].map(event => this.relay!.publish(event)))
    this.sent = events.size
    return this.sent
  }

  status() {
    return { sent: this.sent, accepted: this.accepted, rejected: this.rejected,
      sentMedia: this.sentMedia, receivedMedia: this.receivedMedia, invalidMedia: this.invalidMedia }
  }

  start() {
    if (!this.group || this.rejected || this.sent !== this.approved.size - 1 || this.accepted !== this.sent)
      throw Error('Incomplete signed stage')
    this.relay?.close()
    this.relay = undefined
    return this.group
  }

  observe(bytes: Uint8Array, outgoing: boolean) {
    if (bytes[0] !== 75 || bytes[1] !== 82 || bytes[2] !== 70 || bytes[3] !== 50) this.invalidMedia++
    if (outgoing) this.sentMedia++
    else this.receivedMedia++
  }

  withdraw() {
    if (!this.group || this.group.signal.aborted || this.invalidMedia || this.rejected) return false
    this.group.close()
    return this.group.signal.aborted
  }

  close() {
    this.group?.close()
    this.relay?.close()
    this.secret.fill(0)
  }
}
