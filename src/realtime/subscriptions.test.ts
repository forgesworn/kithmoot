import { describe, expect, it } from 'vitest'
import { planRealtimeSubscriptions } from './subscriptions.js'
import type { SourceBinding } from './adapter.js'

const sender = 'a'.repeat(64)
const publication = (digit: string) => ({ sender, id: digit.repeat(32) })
const camera: SourceBinding = { sender, role: 'camera', audio: publication('1'), video: publication('2') }
const screen: SourceBinding = { sender, role: 'screen', audio: publication('3'), video: publication('4') }

describe('gallery subscriptions at call entry', () => {
  it('leaves audio and a presentation from the same person intact off page', () => {
    const { remote, subscriptions } = planRealtimeSubscriptions([camera, screen], new Set([publication('5').id]))
    expect(remote).toEqual([{ sender, role: 'camera', audio: camera.audio }, screen])
    expect(subscriptions).toEqual([camera.audio!.id, screen.video!.id, screen.audio!.id])
    expect(camera.video).toEqual(publication('2'))
  })

  it('omits a hidden video-only binding and never requests a stale camera id', () => {
    const videoOnly = { ...camera, audio: undefined }
    expect(planRealtimeSubscriptions([videoOnly], new Set([screen.video!.id]))).toEqual({ remote: [], subscriptions: [] })
    const plan = planRealtimeSubscriptions([videoOnly], new Set([camera.video!.id]))
    expect(plan.subscriptions).toEqual([camera.video!.id])
    expect(plan.remote[0]!.video).not.toBe(camera.video)
  })

  it('checks even off-page bindings before selecting subscriptions', () => {
    const plan = (...sources: SourceBinding[]) => planRealtimeSubscriptions(sources, new Set())
    expect(() => plan(camera, { ...screen, audio: camera.video })).toThrow(/duplicate/)
    expect(() => plan({ ...camera, sender: 'b'.repeat(64) })).toThrow(/publication/)
    expect(() => plan({ ...camera, video: { sender, id: 'invalid' } })).toThrow(/publication/)
    expect(() => plan({ sender, role: 'camera' })).toThrow(/binding/)
    expect(() => plan(...Array(33).fill(camera))).toThrow(/sources/)
    expect(() => plan(...Array(34).fill(screen))).toThrow(/sources/)
  })
})
