import type { RtpViewer } from './forwarded-rtp-viewer.js'

type Selection = ReturnType<RtpViewer['page']>

/** A newer choice waits no longer than this for the answer to the last one.
 * On a connection that queues, the answer to "one more camera" waits behind
 * that camera's pictures, and "take it back" must not wait for it. The
 * operator goes by the number of each choice, so their order is safe. */
const ANSWER_MS = 1000

interface GalleryOwner {
  /** A new signal and bound control channel for each admitted generation. */
  signal: AbortSignal
  stats(): Promise<RTCStatsReport>
  /** Stop when `until` ends: a newer choice has taken this one's place. */
  select(update: Selection, until: AbortSignal): Promise<void>
  /** Give up on the whole call if no choice is answered for longer. Leave it
   * out if `select` has a limit of its own. */
  selectMs?: number
  retire(): void
}

/** One listener, one admitted generation. Keep measurement and gains on
 * the device. The operator sees only the latest ordered camera selection.
 * A pending send must never hold up local sink withdrawal, nor a newer
 * choice for long. */
export function followRtpGallery(viewer: RtpViewer, owner: GalleryOwner) {
  if (owner.signal.aborted) throw Error('Inactive RTP gallery')
  let closed = false, reading = false
  let sending: { stop: AbortController; since: number } | undefined
  let pending: Selection | undefined
  let overtake: ReturnType<typeof setTimeout> | undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  const periodic = setInterval(sample, 1000)
  owner.signal.addEventListener('abort', stop, { once: true })

  function stop() {
    if (closed) return
    closed = true
    pending = undefined
    clearInterval(periodic)
    clearTimeout(deadline)
    clearTimeout(overtake)
    sending?.stop.abort()
    sending = undefined
    owner.signal.removeEventListener('abort', stop)
  }

  function failed() {
    if (closed) return
    stop()
    owner.retire()
  }

  async function flush() {
    clearTimeout(overtake)
    if (closed || !pending) return
    if (sending) {
      const wait = sending.since + ANSWER_MS - performance.now()
      if (wait > 0) { overtake = setTimeout(() => void flush(), wait); return }
      sending.stop.abort()
    }
    const update = pending, mine = sending = { stop: new AbortController(), since: performance.now() }
    pending = undefined
    if (owner.selectMs !== undefined) deadline ??= setTimeout(failed, owner.selectMs)
    try { await owner.select(update, mine.stop.signal) }
    catch { if (sending === mine) failed() }
    finally {
      if (sending === mine) {
        clearTimeout(deadline)
        deadline = undefined
        sending = undefined
        if (!closed && pending) void flush()
      }
    }
  }

  function publish(update: Selection) {
    pending = update
    void flush()
  }

  async function sample() {
    if (closed || reading) return
    reading = true
    try {
      let stats: RTCStatsReport | undefined
      try { stats = await owner.stats() } catch { /* Missing data cannot justify recovery. */ }
      if (closed) return
      // Use the viewer's current gains and page, never a snapshot made
      // before the await. A newly hidden speaker cannot restore cameras.
      const update = viewer.sample(stats)
      if (update && !closed) publish(update)
    } catch { failed() }
    finally { reading = false }
  }

  return {
    page(ids: readonly string[]) {
      if (closed) throw Error('Inactive RTP gallery')
      try {
        const update = viewer.page(ids)
        if (!closed) publish(update)
      } catch (error) { failed(); throw error }
    },
    stop,
  }
}
