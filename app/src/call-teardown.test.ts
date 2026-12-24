import { readFileSync } from 'node:fs'
import { describe, expect, test, vi } from 'vitest'
import { leaveCallWithRecordingTeardown } from './call-teardown.js'

describe('call leave media teardown ordering', () => {
  test('cuts local media and detaches outbound tracks synchronously before awaiting recording teardown', async () => {
    const order: string[] = []
    let releaseRecording!: () => void
    const recordingPromise = new Promise<void>(resolve => { releaseRecording = resolve })
    let localStopped = false
    let outboundDetached = false

    const leaving = leaveCallWithRecordingTeardown({
      stopLocalMedia: () => {
        localStopped = true
        order.push('stopLocalMedia')
      },
      detachOutboundTracks: () => {
        outboundDetached = true
        order.push('detachOutboundTracks')
      },
      stopRecording: () => {
        expect(localStopped).toBe(true)
        expect(outboundDetached).toBe(true)
        order.push('stopRecording:start')
        return recordingPromise.then(() => { order.push('stopRecording:done') })
      },
      signOffCall: async () => {
        expect(localStopped).toBe(true)
        expect(outboundDetached).toBe(true)
        order.push('signOffCall')
      },
    })

    // Before recording finalisation finishes, local capture and outbound RTP must already be cut.
    expect(localStopped).toBe(true)
    expect(outboundDetached).toBe(true)
    expect(order.slice(0, 3)).toEqual(['stopLocalMedia', 'detachOutboundTracks', 'stopRecording:start'])

    releaseRecording()
    await leaving
    expect(order).toContain('stopRecording:done')
    expect(order).toContain('signOffCall')
  })

  test('continues call sign-off cleanly even if recording teardown rejects', async () => {
    const signOffCall = vi.fn(async () => {})
    const onRecordingError = vi.fn()
    await leaveCallWithRecordingTeardown({
      stopLocalMedia: () => {},
      detachOutboundTracks: () => {},
      stopRecording: () => Promise.reject(new Error('muxer stalled')),
      signOffCall,
      onRecordingError,
    })
    expect(signOffCall).toHaveBeenCalledOnce()
    expect(onRecordingError).toHaveBeenCalledOnce()
  })

  test('leaveCall in app/src/main.ts cuts local media before awaiting recording teardown', () => {
    const main = readFileSync(new URL('./main.ts', import.meta.url), 'utf8')
    const start = main.indexOf('async function leaveCall(')
    const end = main.indexOf('// A pass that runs out during a call', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const body = main.slice(start, end)
    const dockedIdx = body.indexOf('if (dockedCall) return endDockedCall(reason)')
    const stopIdx = body.indexOf('stopLocalMedia()')
    const awaitRecIdx = body.indexOf('await stopRecording(')
    expect(dockedIdx).toBeGreaterThan(-1)
    expect(stopIdx).toBeGreaterThan(dockedIdx)
    expect(awaitRecIdx).toBe(-1)
    expect(body).toContain('leaveCallWithRecordingTeardown')
  })
})
