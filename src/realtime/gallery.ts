import type { SourceBinding } from './adapter.js'
import { planRealtimeSubscriptions } from './subscriptions.js'

export const GALLERY_VERSION = 1

/** Keep the ordinary subscription list as the initial page, even for a
 * service that doesn't understand paging. Only approved camera pictures
 * may be selected later. Audio and presentation routes remain fixed. */
export function cameraPool(remote: readonly SourceBinding[], initial: readonly string[]): string[] {
  const plan = planRealtimeSubscriptions(remote, new Set(remote.flatMap(s => s.video ? [s.video.id] : [])))
  const cameras = plan.remote.flatMap(s => s.role === 'camera' && s.video ? [s.video.id] : [])
  if (!cameras.length || initial.some(id => !plan.subscriptions.includes(id))
    || plan.subscriptions.some(id => !cameras.includes(id) && !initial.includes(id))) {
    throw new Error('Gallery must include every approved microphone and presentation')
  }
  return cameras
}

/** One outstanding complete replacement per link. A later page supersedes
 * a pending one. An unanswered update is uncertain, never a confirmed page. */
export class GallerySelection {
  #sequence = 0
  #pending?: { finish: (applied: boolean) => void }
  #closed = false
  #selected: Set<string>
  constructor(private readonly cameras: readonly string[], initial: readonly string[],
    private readonly send: (sequence: number, visible: string[]) => void,
    private readonly change: (visible: string[]) => void) {
    this.#selected = new Set(initial)
  }
  accepts(id: string): boolean { return this.#selected.has(id) || !this.cameras.includes(id) }
  select(ids: readonly string[]): Promise<boolean> {
    if (this.#closed || ids.length > this.cameras.length || new Set(ids).size !== ids.length
      || ids.some(id => !this.cameras.includes(id))) return Promise.resolve(false)
    const visible = [...ids]
    this.#pending?.finish(false)
    const sequence = ++this.#sequence
    this.#selected = new Set(visible)
    this.change(visible)
    return new Promise(resolve => {
      let timer: ReturnType<typeof setTimeout>, attempts = 0
      this.#pending = { finish: applied => {
        clearTimeout(timer)
        this.#pending = undefined
        resolve(applied)
      } }
      const transmit = () => {
        if (++attempts > 3) { this.#pending?.finish(false); return }
        timer = setTimeout(transmit, 1000)
        try { this.send(sequence, visible) } catch { /* bounded retry */ }
      }
      transmit()
    })
  }
  acknowledge(sequence: unknown): void {
    if (sequence === this.#sequence) this.#pending?.finish(true)
  }
  close(): void { this.#closed = true; this.#pending?.finish(false) }
}
