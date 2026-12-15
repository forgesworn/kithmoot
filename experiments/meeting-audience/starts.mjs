export function configuredStartRate(env) {
  const value = env.KITHMOOT_AUDIENCE_STARTS_PER_SECOND
  return value === undefined ? undefined : Number(value)
}

// Spread decoder and playlist startup across a short burst. This is
// cooperative pacing for the meeting player, never a grant to see media.
// Only the next free time and aggregate counts live on the server.
export function programmeStarts(rate, now = () => performance.now()) {
  if (!Number.isInteger(rate) || rate < 1 || rate > 2500) {
    throw new Error('Choose 1 to 2,500 programme starts per second')
  }
  const spacing = 1000 / rate
  let next = 0, accepted = 0, deferred = 0, refused = 0, longestMs = 0
  return {
    reserve() {
      const time = now()
      const start = Math.max(time, next)
      const waitMs = Math.ceil(start - time)
      // Leave the rest of the three-second start budget for actual media.
      if (waitMs > 1250) {
        refused++
        return undefined
      }
      next = start + spacing
      accepted++
      if (waitMs) deferred++
      longestMs = Math.max(longestMs, waitMs)
      return waitMs
    },
    stats: () => ({ rate, accepted, deferred, refused, longestMs }),
  }
}
