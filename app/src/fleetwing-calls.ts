import type { FleetwingFactory } from '../../src/fleetwing.js'
import type { ParticipantView } from '../../src/session.js'
import type { DeviceStore } from './device-store.js'

const KEY = 'kithmoot.call.fleetwing.v1'
export const REOPEN = 'Leave and reopen the room to use the new Fleetwing setting. A call already open keeps its current setting.'
export const UNAVAILABLE = 'Fleetwing could not start. Try an up-to-date Chromium browser or turn it off in Settings → Calls and reopen the room.'

export function loadFleetwing(store: DeviceStore): boolean {
  try { return store.get(KEY) === 'on' } catch { return false }
}

export function saveFleetwing(store: DeviceStore, enabled: boolean): boolean {
  try {
    if (enabled) store.set(KEY, 'on')
    else store.remove(KEY)
    return loadFleetwing(store) === enabled
  } catch { return false }
}

/** Each room retains its own choice, including when its call is docked.
 * Two devices on the default setting start no Fleetwing worker. */
export class FleetwingCalls {
  #factory?: FleetwingFactory
  #failed = false
  #verified = false

  constructor(private readonly changed: () => void) {}

  async prepare(): Promise<void> {
    const { prepareFleetwing, fleetwingFactory } = await import('./fleetwing-media.js')
    const module = await prepareFleetwing()
    this.#failed = false
    this.#verified = false
    this.#factory = fleetwingFactory(module, result => {
      if (result === 'failed') this.#failed = true
      if (result === 'received') this.#verified = true
      this.changed()
    })
  }

  readonly create: FleetwingFactory = context => {
    try {
      if (!this.#factory) throw Error(UNAVAILABLE)
      return this.#factory(context)
    } catch (error) {
      this.#failed = true
      this.changed()
      throw error
    }
  }

  get status(): string {
    if (this.#failed) return 'A Fleetwing connection failed. Leave and rejoin to retry. No automatic fallback.'
    return this.#verified ? 'Fleetwing · Received signed media' : 'Fleetwing required · Waiting for signed media'
  }
}

export function fleetwingNotice(mode: FleetwingCalls | undefined, views: ParticipantView[], call: string, local: string,
  required = !!mode, preparation?: 'preparing' | 'failed' | 'ready'): string {
  const remoteRequires = views.some(v => v.call?.id === call && v.fleetwingDevices?.some(d => d !== local))
  if (!required && !remoteRequires) return ''
  if (preparation === 'preparing') return 'Preparing signed media…'
  const mismatch = required ? views.some(view => view.call?.id === call && view.call.devices.some(device =>
    device !== local && !view.fleetwingDevices?.includes(device) && !view.fleetwingReadyDevices?.includes(device)))
    : !mode || views.some(v => v.call?.id === call && v.fleetwingDevices?.some(d => d !== local && !v.fleetwingReadyDevices?.includes(d)))
  if (mismatch) return preparation === 'failed'
    ? 'Some devices cannot exchange media with you. This device could not start Fleetwing. Try an updated app or Chromium browser.'
    : 'Some devices cannot exchange media yet. If this continues, update KithMoot on those devices to use signed media.'
  return mode?.status ?? ''
}
