/** Notice a connection that is up but brings nothing. The forwarder's end can
 * lose its right to send while this end's own checks still succeed, and then
 * nobody hears anybody although every screen says connected.
 *
 * Count looks, not time: a device that was asleep has missed nothing yet. */
export const ASK_AFTER = 4, GIVE_UP_AFTER = 12

export interface RtpArrival {
  signal: AbortSignal
  /** Packets received so far, of any kind. */
  received(): Promise<number>
  /** What somebody else is sending that this device should be getting. A
   * microphone that is on always sends. A camera nearly always does. A shared
   * screen may send nothing while it does not change, so it is not counted. */
  expected(): 'sound' | 'picture' | undefined
  /** Is this device's place at the node still good? Closes the audience if
   * the node says it is not. */
  ask(): Promise<void>
  /** The node sees nothing wrong, and there is still no sound. */
  lost(): void
}

export function watchRtpArrival({ signal, received, expected, ask, lost }: RtpArrival, everyMs = 1000): void {
  let last = -1, silent = 0, busy = false
  const timer = setInterval(async () => {
    if (busy) return
    busy = true
    try {
      const now = await received(), missing = expected()
      if (signal.aborted) return
      if (now !== last || !missing) { last = now; silent = 0; return }
      silent++
      if (silent >= GIVE_UP_AFTER && missing === 'sound') { stop(); lost() } else if (silent % ASK_AFTER === 0) await ask()
    } catch { /* Not knowing is no reason to end a call. */ } finally { busy = false }
  }, everyMs)
  function stop(): void { clearInterval(timer); signal.removeEventListener('abort', stop) }
  if (signal.aborted) stop()
  else signal.addEventListener('abort', stop, { once: true })
}
