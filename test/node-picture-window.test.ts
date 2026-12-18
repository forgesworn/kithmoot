import { describe, expect, it } from 'vitest'
import { PictureWindow } from './node-picture-window.js'

function feed(n: number, generation = 'A') {
  return { generation, audio: n, picture: { role: 'camera', stream: 'camera1', hash: n, presented: n, received: n, decoded: n, freezes: 0, frozenMs: 0 } }
}

describe('picture progress through call renewal', () => {
  it('records a frozen tile despite fresh audio, decoded frames and a moving share', () => {
    const camera = new PictureWindow(), share = new PictureWindow()
    for (let n = 1; n <= 12; n++) {
      const stuck = feed(n)
      stuck.picture.hash = 1
      const state = camera.observe(n * 1000, [stuck])
      share.observe(n * 1000, [feed(n)])
      if (n > 1) expect(state).toMatchObject({ audio: true, decoded: true, moving: false })
    }
    expect(share.maxPictureGapMs).toBe(2000)
    expect(camera.maxPictureGapMs).toBe(12000)
  })

  it('counts missing samples, replacements and counter resets against the original deadline', () => {
    const window = new PictureWindow()
    window.observe(1000, [feed(1)])
    window.observe(2000, [feed(2)])
    expect(window.observe(3000, [feed(10, 'B')])).toMatchObject({ audio: false, moving: false })
    expect(window.observe(4000, [feed(1, 'B')])).toMatchObject({ reset: true, moving: false })
    window.observe(5000, [])
    expect(window.observe(11000, [feed(2, 'B')])).toMatchObject({ sampleGapMs: 6000, moving: false })
    expect(window.observe(13000, [feed(3, 'B')]).moving).toBe(true)
    expect(window.maxPictureGapMs).toBe(11000)
  })

  it('requires decode, presentation and changed content on the same stream', () => {
    for (const field of ['decoded', 'presented', 'stream'] as const) {
      const window = new PictureWindow()
      window.observe(1000, [feed(1)])
      const after = feed(2)
      if (field === 'stream') after.picture.stream = 'camera2'
      else after.picture[field] = 1
      expect(window.observe(2000, [after]).moving).toBe(false)
    }
  })
})
