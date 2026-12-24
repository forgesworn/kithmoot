import { expect, it, vi } from 'vitest'
import { RtpFramePipes, type RtpFrameTransformer } from '../app/src/forwarded-rtp-transforms.js'

function fixture(sending: boolean) {
  const lifetime = new AbortController()
  const digest = 'bb'.repeat(32), publication = 'cc'.repeat(16)
  const close = vi.fn(() => lifetime.abort())
  const convert = vi.fn((data: ArrayBuffer) => {
    const first = new Uint8Array(data)[0]
    if (first === 0) throw Error('Rejected frame')
    if (first === 11) lifetime.abort()
    return new Uint8Array([first + 1]).buffer as ArrayBuffer
  })
  const transform = vi.fn(() => convert)
  const pipes = new RtpFramePipes({
    digest, signal: lifetime.signal, close, transform,
    slots: [{ local: sending, sibling: false, id: publication, sender: 'device', role: 'mic', video: false, screen: false }],
  })
  let source!: ReadableStreamDefaultController<RTCEncodedAudioFrame | RTCEncodedVideoFrame>
  const output: number[] = []
  const stream: RtpFrameTransformer = {
    options: { digest, publication, index: 0, sending },
    readable: new ReadableStream({ start(c) { source = c } }),
    writable: new WritableStream({ write(frame) { output.push(new Uint8Array(frame.data)[0]) } }),
  }
  const send = (v: number) => source.enqueue({ data: new Uint8Array([v]).buffer } as RTCEncodedAudioFrame)
  return { lifetime, pipes, transform, stream, send, close, output, source, convert }
}

it('refuses a transform from a previous audience or a different publication before selecting a cipher', async () => {
  for (const mismatch of [{ digest: 'ab'.repeat(32) }, { publication: 'ad'.repeat(16) },
    { sending: false }, { index: NaN }, { index: -1 }, { index: 1 }]) {
    const { pipes, transform, stream, close } = fixture(true)
    await expect(pipes.connect({ ...stream, options: { ...stream.options, ...mismatch } })).rejects.toThrow()
    expect(transform).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledOnce()
    expect(pipes.installed(0)).toBe(false)
  }
})

it('permits only one installed transform for a publication', async () => {
  const { pipes, stream, lifetime, transform } = fixture(true)
  const active = pipes.connect(stream)
  expect(pipes.installed(0)).toBe(true)
  await expect(pipes.connect(stream)).rejects.toThrow()
  await active
  expect(lifetime.signal.aborted).toBe(true)
  expect(transform).toHaveBeenCalledOnce()
})

it('never writes unconverted sender data and closes the group if encoding fails', async () => {
  const { pipes, stream, transform, send, output, close } = fixture(true)
  const active = pipes.connect(stream)
  expect(transform).toHaveBeenCalledWith('device', 'mic')
  send(41)
  await vi.waitFor(() => expect(output).toEqual([42]))
  send(0)
  await expect(active).rejects.toThrow('Rejected frame')
  expect(output).toEqual([42])
  expect(close).toHaveBeenCalledOnce()
})

it('drops rejected input, continues receiving and stops on withdrawal', async () => {
  const { pipes, stream, send, output, lifetime, close } = fixture(false)
  const received: boolean[] = []
  const active = pipes.connect(stream, ok => received.push(ok))
  send(0)
  send(6)
  await vi.waitFor(() => expect(output).toEqual([7]))
  // The approval ends while this one is being converted.
  send(11)
  await active
  expect(received).toEqual([false, true])
  expect(output).toEqual([7])
  expect(close).not.toHaveBeenCalled()
  expect(pipes.installed(0)).toBe(false)
})

it('withdraws if a transform stops while the grant is live', async () => {
  const { pipes, stream, source, close } = fixture(false)
  const active = pipes.connect(stream)
  source.close()
  await expect(active).rejects.toThrow('Unexpected end')
  expect(close).toHaveBeenCalledOnce()
})
