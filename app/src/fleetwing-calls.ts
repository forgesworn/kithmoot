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

  get failed(): boolean { return this.#failed }

  /** One signed frame has passed its check since this join. It stays true
   *  after its sender leaves, so it is history, not the state of the call. */
  get received(): boolean { return this.#verified }
}

export interface FleetwingNotices {
  /** On the call itself: something is wrong, or still has to happen. */
  stage: string
  /** In More > Connection details: working as it should, and what that means. */
  details: string[]
}

/** Never both: a warning on the call leaves no reassurance in the details. */
export function fleetwingNotices(mode: Pick<FleetwingCalls, 'failed' | 'received'> | undefined, views: ParticipantView[], call: string, local: string,
  required = !!mode, preparation?: 'preparing' | 'failed' | 'ready'): FleetwingNotices {
  const stage = (text: string): FleetwingNotices => ({ stage: text, details: [] })
  const remoteRequires = views.some(v => v.call?.id === call && v.fleetwingDevices?.some(d => d !== local))
  if (!required && !remoteRequires) return stage('')
  if (preparation === 'preparing') return stage('Preparing signed media…')
  const mismatch = required ? views.some(view => view.call?.id === call && view.call.devices.some(device =>
    device !== local && !view.fleetwingDevices?.includes(device) && !view.fleetwingReadyDevices?.includes(device)))
    : !mode || views.some(v => v.call?.id === call && v.fleetwingDevices?.some(d => d !== local && !v.fleetwingReadyDevices?.includes(d)))
  if (mismatch) return stage(preparation === 'failed'
    ? 'Some devices cannot exchange media with you. This device could not start Fleetwing. Try an updated app or Chromium browser.'
    : 'Some devices cannot exchange media yet. If this continues, update KithMoot on those devices to use signed media.')
  if (!mode) return stage('')
  if (mode.failed) return stage('A Fleetwing connection failed. Leave and rejoin to retry. No automatic fallback.')
  return { stage: '', details: mode.received
    ? ['Fleetwing · Received signed media',
      'This device has received and checked at least one signed frame since it joined the call. One frame cannot verify everyone in the call or cover every device, microphone or picture.']
    : ['Fleetwing required · Waiting for signed media',
      'This device has not checked a signed frame since it joined the call. That is normal until somebody else’s sound or picture arrives.'] }
}
