import type { RtpViewer } from './forwarded-rtp-viewer.js'

type Selection = ReturnType<RtpViewer['page']>

interface GalleryOwner {
  /** A new signal and bound control channel for each admitted generation. */
  signal: AbortSignal
  stats(): Promise<RTCStatsReport>
  select(update: Selection): Promise<void>
  /** Give up on the whole call if one choice takes longer. Leave it out if
   * `select` has a limit of its own. */
  selectMs?: number
  retire(): void
}

/** One listener, one admitted generation. Keep measurement and gains on
 * the device. The operator sees only the latest ordered camera selection.
 * A pending send must never hold up local sink withdrawal. */
export function followRtpGallery(viewer: RtpViewer, owner: GalleryOwner) {
  if (owner.signal.aborted) throw Error('Inactive RTP gallery')
  let closed = false, reading = false, sending = false
  let pending: Selection | undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  const periodic = setInterval(sample, 1000)
  owner.signal.addEventListener('abort', stop, { once: true })

  function stop() {
    if (closed) return
    closed = true
    pending = undefined
    clearInterval(periodic)
    clearTimeout(deadline)
    owner.signal.removeEventListener('abort', stop)
  }

  function failed() {
    if (closed) return
    stop()
    owner.retire()
  }

  async function flush() {
    if (closed || sending || !pending) return
    const update = pending
    pending = undefined
    sending = true
    if (owner.selectMs !== undefined) deadline = setTimeout(failed, owner.selectMs)
    try { await owner.select(update) }
    catch { failed() }
    finally {
      clearTimeout(deadline)
      sending = false
      if (!closed && pending) void flush()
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
