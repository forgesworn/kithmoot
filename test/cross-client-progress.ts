/** Only the native guest sends to this fixture. Its transport, decoder
 * and on-screen tile must each make progress through relay renewals. */
export type GuestCounters = Record<'audio' | 'video' | 'tile', Record<string, number>>

export function guestProgress(initial: GuestCounters) {
  const previous = structuredClone(initial)
  const missed = { audio: 0, video: 0, tile: 0 }
  return (sample: GuestCounters) => {
    let resets = 0
    const stalled: string[] = []
    const delta = (kind: keyof GuestCounters) => {
      let added = 0
      for (const [key, count] of Object.entries(sample[kind])) {
        const before = previous[kind][key] ?? 0
        if (count < before && kind === 'video') resets++
        added += count < before ? count : count - before
        previous[kind][key] = count
      }
      // A missing stats tick must not make the same old total count
      // again. Keep the baseline across gaps and interval boundaries.
      missed[kind] = added > 0 ? 0 : missed[kind] + 1
      if (missed[kind] >= 3) stalled.push(kind)
      return added
    }
    const audio = delta('audio'), video = delta('video'), tile = delta('tile')
    return { audio, video, tile, resets, stalled }
  }
}
