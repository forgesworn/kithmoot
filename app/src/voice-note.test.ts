import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { VoiceNote, VOICE_NOTE_MAX_BYTES, VOICE_NOTE_MAX_MS } from './voice-note.js'

class Track extends EventTarget {
  readyState = 'live'
  stop = vi.fn(() => { this.readyState = 'ended' })
}
class Recorder extends EventTarget {
  static instances: Recorder[] = []
  static isTypeSupported = vi.fn((type: string) => type.startsWith('audio/webm'))
  state: RecordingState = 'inactive'
  mimeType: string
  constructor(_stream: MediaStream, options: MediaRecorderOptions) {
    super(); this.mimeType = options.mimeType!; Recorder.instances.push(this)
  }
  start = vi.fn(() => { this.state = 'recording' })
  stop = vi.fn(() => { this.state = 'inactive' })
  data(blob: Blob) { this.dispatchEvent(Object.assign(new Event('dataavailable'), { data: blob })) }
  finish() { this.dispatchEvent(new Event('stop')) }
}
let track: Track
let stream: MediaStream
let getUserMedia: ReturnType<typeof vi.fn>
let revoke: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.useFakeTimers()
  Recorder.instances = []
  track = new Track()
  stream = { getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream
  getUserMedia = vi.fn().mockResolvedValue(stream)
  revoke = vi.fn()
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
  vi.stubGlobal('MediaRecorder', Recorder)
  vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:note'), revokeObjectURL: revoke })
  vi.stubGlobal('File', class extends Blob { name: string; constructor(parts: BlobPart[], name: string, options: FilePropertyBag) { super(parts, options); this.name = name } })
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

test('records only the microphone, stops it, and exposes an unsent preview until cleared', async () => {
  const changes: string[] = []
  const note = new VoiceNote(state => changes.push(state.status))
  await note.start()
  expect(getUserMedia).toHaveBeenCalledWith({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false })
  const recorder = Recorder.instances[0]!
  expect(recorder.start).toHaveBeenCalledWith(1000)
  recorder.data(new Blob(['speech']))
  note.stop(); recorder.finish()
  expect(note.state.status).toBe('ready')
  if (note.state.status !== 'ready') throw Error('missing recording')
  expect(note.state.file.name).toBe('Voice note.webm')
  expect(note.state.file.size).toBe(6)
  expect(track.stop).toHaveBeenCalledOnce()
  note.clear()
  expect(revoke).toHaveBeenCalledWith('blob:note')
  expect(changes).toEqual(['requesting', 'recording', 'stopping', 'ready', 'idle'])
})

test('cancelling while permission is pending stops a late stream without starting a recorder', async () => {
  let grant!: (stream: MediaStream) => void
  getUserMedia.mockReturnValue(new Promise<MediaStream>(resolve => { grant = resolve }))
  const note = new VoiceNote(() => {})
  const pending = note.start()
  note.clear(); grant(stream); await pending
  expect(track.stop).toHaveBeenCalledOnce()
  expect(Recorder.instances).toHaveLength(0)
  expect(note.state.status).toBe('idle')
})

test('permission refusal and interrupted capture give an error and release resources', async () => {
  getUserMedia.mockRejectedValueOnce(new DOMException('denied', 'NotAllowedError'))
  const note = new VoiceNote(() => {})
  await note.start()
  expect(note.state).toEqual({ status: 'error', message: 'Microphone permission was not granted.' })
  await note.start()
  const recorder = Recorder.instances[0]!
  track.dispatchEvent(new Event('ended'))
  expect(note.state.status).toBe('error')
  expect(track.stop).toHaveBeenCalledOnce()
  recorder.finish()
  expect(note.state.status).toBe('error')
})

test('duration limit stops recording; a size overflow discards it', async () => {
  const note = new VoiceNote(() => {})
  await note.start()
  const first = Recorder.instances[0]!
  first.data(new Blob(['speech']))
  await vi.advanceTimersByTimeAsync(VOICE_NOTE_MAX_MS)
  expect(note.state.status).toBe('stopping')
  first.finish()
  expect(note.state.status).toBe('ready')
  note.clear()
  track = new Track()
  stream = { getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream
  getUserMedia.mockResolvedValue(stream)
  await note.start()
  Recorder.instances[1]!.data(new Blob([new Uint8Array(VOICE_NOTE_MAX_BYTES + 1)]))
  expect(note.state.status).toBe('error')
  expect(track.stop).toHaveBeenCalledOnce()
})

test('stop releases the microphone even if the recorder never delivers its final chunk', async () => {
  const note = new VoiceNote(() => {})
  await note.start()
  note.stop()
  expect(track.stop).toHaveBeenCalledOnce()
  vi.advanceTimersByTime(5001)
  expect(note.state.status).toBe('error')
  Recorder.instances[0]!.finish()
  expect(note.state.status).toBe('error')
})
