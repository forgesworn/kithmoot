/**
 * When the desktop updaters ask. Every interval carries +/-20% jitter, so
 * copies that started together do not keep asking together and a server
 * cannot read a copy's launch time from the rhythm of its requests. Failures
 * back the interval off, doubling up to a ceiling, and a success resets it.
 */

export const SPREAD = 0.2

/** `ms` spread uniformly over +/-20%. `random` returns [0, 1). */
export const jitter = (ms, random = Math.random) => Math.max(1, Math.round(ms * (1 - SPREAD + 2 * SPREAD * random())))

/** `ms` doubled once per consecutive failure, never past `maxMs` (and never
 *  below `ms` itself). */
export const backedOff = (ms, failures, maxMs) => Math.min(ms * 2 ** Math.min(Math.max(0, failures), 16), Math.max(ms, maxMs))

/**
 * One self-rescheduling timer. `run` is called after the first (jittered)
 * delay and then once per jittered interval, backed off by `failures()`,
 * until `stop()`. When `run` returns a promise the next delay is chosen once
 * it settles, so `failures()` already counts that check.
 */
export function createTicker({
  run,
  initialDelayMs,
  intervalMs,
  maxIntervalMs = intervalMs,
  failures = () => 0,
  random = Math.random,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
}) {
  let timer
  let stopped = true
  const fire = () => {
    timer = undefined
    if (stopped) return
    const next = () => {
      if (!stopped && timer === undefined) timer = setTimeoutFn(fire, jitter(backedOff(intervalMs, failures(), maxIntervalMs), random))
    }
    let result
    try { result = run() } catch { /* a failing check must not stop the schedule */ }
    // An asynchronous check is waited for, so the back-off counts its outcome.
    if (typeof result?.then === 'function') result.then(next, next)
    else next()
  }
  return Object.freeze({
    start() {
      if (!stopped) return false
      stopped = false
      timer = setTimeoutFn(fire, jitter(initialDelayMs, random))
      return true
    },
    stop() {
      stopped = true
      if (timer !== undefined) clearTimeoutFn(timer)
      timer = undefined
    },
    get running() { return !stopped },
  })
}
