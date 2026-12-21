/** A local, unsent microphone recording. The caller owns the room and UI. */
export type VoiceNoteState =
  | { status: 'idle' | 'requesting' | 'recording' | 'stopping' }
  | { status: 'ready'; file: File; url: string }
  | { status: 'error'; message: string }

export const VOICE_NOTE_MAX_MS = 120_000
export const VOICE_NOTE_MAX_BYTES = 10 * 1024 * 1024
const TYPES = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4']

export class VoiceNote {
  state: VoiceNoteState = { status: 'idle' }
  #generation = 0
  #stream?: MediaStream
  #recorder?: MediaRecorder
  #timer?: ReturnType<typeof setTimeout>
  #chunks: Blob[] = []
  #bytes = 0

  constructor(private readonly onChange: (state: VoiceNoteState) => void) {}

  #set(state: VoiceNoteState): void { this.state = state; this.onChange(state) }

  /** Must be invoked from a deliberate gesture, after the caller checks call state. */
  async start(): Promise<void> {
    if (this.state.status !== 'idle' && this.state.status !== 'error') return
    const generation = ++this.#generation
    this.#set({ status: 'requesting' })
    if (generation !== this.#generation) return
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') throw new Error('Voice recording is unavailable on this device.')
      const type = TYPES.find(value => MediaRecorder.isTypeSupported(value))
      if (!type) throw new Error('This device cannot make a supported voice recording.')
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false })
      if (generation !== this.#generation) { stream.getTracks().forEach(track => track.stop()); return }
      this.#stream = stream
      const audio = stream.getAudioTracks()
      if (!audio.length || audio.some(track => track.readyState !== 'live')) throw new Error('The microphone is unavailable.')
      for (const track of audio) track.addEventListener('ended', () => {
        if (generation === this.#generation) this.#fail('The microphone was interrupted. Please record again.')
      }, { once: true })
      const recorder = new MediaRecorder(stream, { mimeType: type })
      this.#recorder = recorder
      recorder.addEventListener('dataavailable', event => {
        if (generation !== this.#generation || !event.data.size) return
        this.#bytes += event.data.size
        if (this.#bytes > VOICE_NOTE_MAX_BYTES) { this.#fail('The recording is too large. Please record a shorter note.'); return }
        this.#chunks.push(event.data)
      })
      recorder.addEventListener('error', () => { if (generation === this.#generation) this.#fail('Recording failed. Please try again.') })
      recorder.addEventListener('stop', () => {
        if (generation !== this.#generation) return
        const mime = recorder.mimeType || type
        const blob = new Blob(this.#chunks, { type: mime })
        this.#release()
        if (!blob.size) { this.#set({ status: 'error', message: 'No sound was recorded. Please try again.' }); return }
        const extension = mime.startsWith('audio/mp4') ? 'm4a' : mime.startsWith('audio/ogg') ? 'ogg' : 'webm'
        const file = new File([blob], `Voice note.${extension}`, { type: mime })
        this.#set({ status: 'ready', file, url: URL.createObjectURL(file) })
      })
      recorder.start(1000)
      this.#timer = setTimeout(() => this.stop(), VOICE_NOTE_MAX_MS)
      this.#set({ status: 'recording' })
    } catch (error) {
      if (generation !== this.#generation) return
      const name = error instanceof Error ? error.name : ''
      this.#fail(name === 'NotAllowedError' || name === 'SecurityError'
        ? 'Microphone permission was not granted.'
        : error instanceof Error ? error.message : 'The microphone could not be opened.')
    }
  }

  stop(): void {
    if (this.state.status !== 'recording' || !this.#recorder) return
    this.#set({ status: 'stopping' })
    try {
      this.#recorder.stop()
      this.#stream?.getTracks().forEach(track => track.stop())
      this.#stream = undefined
      clearTimeout(this.#timer)
      if (this.#recorder) this.#timer = setTimeout(() => this.#fail('Recording could not be finished. Please try again.'), 5000)
    } catch { this.#fail('Recording could not be finished. Please try again.') }
  }

  /** Discard, or release the preview after its File was added to a draft. */
  clear(): void {
    ++this.#generation
    if (this.state.status === 'ready') URL.revokeObjectURL(this.state.url)
    this.#release()
    this.#set({ status: 'idle' })
  }

  #fail(message: string): void {
    ++this.#generation
    this.#release()
    this.#set({ status: 'error', message })
  }

  #release(): void {
    clearTimeout(this.#timer); this.#timer = undefined
    const recorder = this.#recorder; this.#recorder = undefined
    if (recorder && recorder.state !== 'inactive') { try { recorder.stop() } catch { /* Already stopped. */ } }
    const stream = this.#stream; this.#stream = undefined
    stream?.getTracks().forEach(track => track.stop())
    this.#chunks = []; this.#bytes = 0
  }
}
