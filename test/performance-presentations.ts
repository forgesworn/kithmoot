/** Two synthetic presenters. Only anonymous slot and counter values leave the page. */
export interface PresentationFrame {
  presenter: number
  frame: number | null
}

/** Read the small binary strip in the actual call tiles. The name on each
 * tile picks the expected source. A camera, a swapped share or two copies
 * of one share cannot satisfy both slots. Runs in the browser. */
export function readPresentations(receiver: number): PresentationFrame[] {
  const canvas = document.createElement('canvas')
  canvas.width = 160
  canvas.height = 90
  const context = canvas.getContext('2d', { willReadFrequently: true })!
  return [1, 2].filter(presenter => presenter !== receiver).map(presenter => {
    const videos = document.querySelectorAll<HTMLVideoElement>(
      `#room .media[data-owner-name="Device ${presenter}"] > video.screenPreview`)
    const video = videos[0]
    const absent = { presenter, frame: null }
    if (videos.length !== 1 || !video || video.paused || video.readyState < 2 || !video.videoWidth) return absent
    const rect = video.getBoundingClientRect()
    if (!rect.width || !rect.height || rect.right <= 0 || rect.bottom <= 0 || rect.top >= innerHeight ||
        rect.left >= innerWidth || getComputedStyle(video).visibility !== 'visible') return absent
    context.drawImage(video, 0, 0, 160, 90)
    const pixels = context.getImageData(0, 85, 160, 1).data
    let word = 0
    for (let bit = 0; bit < 16; bit++) {
      const level = pixels[4 * (bit * 10 + 5)]!
      if (level > 64 && level < 192) return absent
      if (level >= 192) word |= 1 << bit
    }
    if ((word >>> 12) !== (presenter === 1 ? 0xa : 0x5)) return absent
    return { presenter, frame: word & 0xfff }
  })
}

/** Compare consecutive samples per receiver, including counter wrap. */
export function presentationFaults(receiver: number, current: PresentationFrame[], previous?: PresentationFrame[]) {
  const faults: { receiver: number; presenter: number; reason: 'missing' | 'stalled' }[] = []
  for (const presenter of [1, 2]) {
    if (presenter === receiver) continue
    const matches = current.filter(frame => frame.presenter === presenter)
    const now = matches[0]?.frame
    const before = previous?.find(frame => frame.presenter === presenter)?.frame
    if (matches.length !== 1 || now == null) faults.push({ receiver, presenter, reason: 'missing' })
    else if (before != null) {
      // A backwards counter or a repeat cannot be forward movement. At
      // 12 fps half the range lasts over two minutes between samples.
      const advance = (now - before) & 0xfff
      if (!advance || advance >= 2048) faults.push({ receiver, presenter, reason: 'stalled' })
    }
  }
  return faults
}
