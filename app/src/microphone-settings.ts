import { NOISE_GATE_DEFAULT_DB, NOISE_GATE_MAX_DB, NOISE_GATE_MIN_DB } from '../../src/noise-gate.js'
import type { MicInputMeter, MicPipeline } from './voice-pipeline.js'

interface Hooks {
  call(): string | undefined
  microphone(): MicPipeline | undefined
  live(): boolean
  threshold(): number | null
  setThreshold(threshold: number | null): void
  device(): string | undefined
  setDevice(deviceId: string): void
  createTest(onFailure: () => void): Promise<MicPipeline>
}

export function installMicrophoneSettings(hooks: Hooks) {
  const dialog = document.querySelector<HTMLDialogElement>('#microphoneSettings')!
  const enabled = dialog.querySelector<HTMLInputElement>('#micGateEnabled')!
  const threshold = dialog.querySelector<HTMLInputElement>('#micGateThreshold')!
  const value = dialog.querySelector<HTMLOutputElement>('#micGateValue')!
  const meter = dialog.querySelector<HTMLMeterElement>('#micGateMeter')!
  const track = dialog.querySelector<HTMLElement>('#micGateTrack')!
  const inputValue = dialog.querySelector<HTMLElement>('#micGateInputValue')!
  const status = dialog.querySelector<HTMLElement>('#micGateStatus')!
  const message = dialog.querySelector<HTMLElement>('#micGateMessage')!
  const soundcheck = dialog.querySelector<HTMLButtonElement>('#micGateSoundcheck')!
  const player = dialog.querySelector<HTMLAudioElement>('#micGateAudio')!
  const setup = dialog.querySelector<HTMLElement>('#micTestSetup')!
  const device = dialog.querySelector<HTMLSelectElement>('#micTestInput')!
  const test = dialog.querySelector<HTMLButtonElement>('#micTestToggle')!
  let anchor: HTMLElement | undefined
  let call: string | undefined
  let watched: MicPipeline | undefined
  let recording: AbortController | undefined
  let localTest: AbortController | undefined
  let localPipeline: MicPipeline | undefined
  let testError = ''
  let inputList = 0
  let clip: string | undefined
  threshold.min = String(NOISE_GATE_MIN_DB)
  threshold.max = String(NOISE_GATE_MAX_DB)

  function clearClip(): void {
    player.pause()
    player.removeAttribute('src')
    player.load()
    player.hidden = true
    if (clip) URL.revokeObjectURL(clip)
    clip = undefined
  }

  function paintMeter(reading: MicInputMeter): void {
    if (!dialog.open || !watched || hooks.call() !== call || (call && !hooks.live())) return
    meter.value = reading.db
    track.style.setProperty('--mic-level', percentage(meter.value))
    track.toggleAttribute('data-overload', meter.value >= -1)
    const next = `${Math.round(meter.value)} dBFS`
    if (next !== inputValue.textContent) inputValue.textContent = next
    paintStatus(!enabled.checked ? 'off' : reading.open ? 'open' : 'closed')
  }

  function percentage(db: number): string {
    return `${(db - meter.min) / (meter.max - meter.min) * 100}%`
  }

  function paintStatus(state: 'off' | 'open' | 'closed' | 'waiting'): void {
    if (status.dataset.state === state) return
    status.dataset.state = state
    status.textContent = state === 'waiting' ? 'Awaiting input' : `Gate ${state}`
  }

  function refresh(): void {
    if (!dialog.open) return
    if (hooks.call() !== call) { stopTest(); dialog.close(); return }
    const pipeline = call ? hooks.microphone() : localPipeline
    const live = pipeline && !pipeline.state.blocked && (call ? hooks.live() : !!localTest)
    const input = live && pipeline.state.status === 'ready' ? pipeline : undefined
    if (input !== watched) {
      watched?.watchInput()
      watched = input
      watched?.watchInput(paintMeter)
      if (watched) {
        paintStatus(enabled.checked ? 'waiting' : 'off')
        message.textContent = ''
      }
    }
    if (!watched) {
      meter.value = meter.min
      track.style.setProperty('--mic-level', '0%')
      track.removeAttribute('data-overload')
      inputValue.textContent = '—'
      paintStatus(enabled.checked ? 'waiting' : 'off')
    }
    message.textContent = watched ? '' : call
      ? live ? 'Live meter unavailable on this device.' : 'Turn on your microphone to hear a soundcheck.'
      : testError || (localTest ? 'Starting microphone…' : '')
    test.textContent = localTest ? 'Stop test' : 'Test microphone'
    soundcheck.disabled = !watched || !!recording
  }

  async function listInputs(): Promise<void> {
    const listed = ++inputList
    const selected = hooks.device() ?? ''
    const inputs = await navigator.mediaDevices?.enumerateDevices().catch(() => []) ?? []
    if (inputList !== listed || !dialog.open || call) return
    const choices = inputs.filter(input => input.kind === 'audioinput' && input.deviceId &&
      input.deviceId !== 'default' && input.deviceId !== 'communications')
    device.replaceChildren(new Option('System default', ''))
    if (selected && !choices.some(input => input.deviceId === selected)) {
      device.add(new Option(selected === 'default' ? 'Browser default' : 'Saved microphone', selected))
    }
    choices.forEach((input, index) => device.add(new Option(input.label || `Microphone ${index + 1}`, input.deviceId)))
    device.value = selected
  }

  function cancelRecording(): void {
    recording?.abort()
    recording = undefined
    soundcheck.textContent = 'Record a soundcheck'
  }

  function stopTest(): void {
    localTest?.abort()
    localTest = undefined
    if (watched === localPipeline) {
      watched?.watchInput()
      watched = undefined
    }
    localPipeline?.stop()
    localPipeline = undefined
    if (!call) cancelRecording()
  }

  async function startTest(): Promise<void> {
    if (!dialog.open || call || localTest || document.hidden) return
    const active = localTest = new AbortController()
    let pipeline: MicPipeline | undefined
    testError = ''
    clearClip()
    refresh()
    try {
      pipeline = await hooks.createTest(() => {
        if (active.signal.aborted) return
        stopTest()
        testError = 'The microphone stopped. Check the input and try again.'
        refresh()
      })
      if (active.signal.aborted) { pipeline.stop(); return }
      localPipeline = pipeline
      const deviceId = hooks.device()
      await pipeline.start({ deviceId, requireDevice: !!deviceId && deviceId !== 'default' })
      if (active.signal.aborted) return
      if (pipeline.state.status !== 'ready') throw new Error('The audio processor is unavailable.')
      void listInputs()
    } catch (error) {
      if (active.signal.aborted) return
      stopTest()
      const name = error instanceof DOMException ? error.name : ''
      testError = name === 'NotAllowedError'
        ? 'Allow microphone access in your browser or system settings, then try again.'
        : 'Couldn’t test this microphone. Check that it’s connected, or choose another input.'
    }
    refresh()
  }

  function showThreshold(): void {
    const db = threshold.valueAsNumber
    value.textContent = enabled.checked ? `${db} dBFS` : 'Off'
    threshold.setAttribute('aria-valuetext', value.textContent)
    track.dataset.enabled = String(enabled.checked)
    track.style.setProperty('--mic-threshold', percentage(db))
    threshold.disabled = !enabled.checked
  }

  function setThreshold(): void {
    showThreshold()
    if (!enabled.checked) paintStatus('off')
    const setting = enabled.checked ? threshold.valueAsNumber : null
    hooks.setThreshold(setting)
    localPipeline?.setNoiseGate(setting)
  }

  enabled.addEventListener('change', setThreshold)
  threshold.addEventListener('input', setThreshold)
  dialog.addEventListener('close', () => {
    stopTest()
    watched?.watchInput()
    watched = undefined
    cancelRecording()
    clearClip()
    message.textContent = ''
    if (anchor?.isConnected) anchor.focus({ preventScroll: true })
    anchor = undefined
    call = undefined
  })
  test.addEventListener('click', () => {
    if (localTest) { stopTest(); refresh() }
    else void startTest()
  })
  device.addEventListener('change', () => {
    const testing = !!localTest
    stopTest()
    clearClip()
    testError = ''
    hooks.setDevice(device.value)
    refresh()
    if (testing) void startTest()
  })
  navigator.mediaDevices?.addEventListener('devicechange', () => { if (!setup.hidden && dialog.open) void listInputs() })
  function suspendTest(): void {
    if (call || !dialog.open) return
    stopTest()
    clearClip()
    refresh()
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden) suspendTest() })
  window.addEventListener('pagehide', suspendTest)
  soundcheck.addEventListener('click', async () => {
    if (!watched || recording) return
    const pipeline = watched
    const started = recording = new AbortController()
    clearClip()
    message.textContent = ''
    soundcheck.disabled = true
    soundcheck.textContent = 'Recording soundcheck…'
    let failed = false
    try {
      const audio = await pipeline.preview(undefined, started.signal)
      if (recording !== started || !dialog.open || watched !== pipeline || hooks.call() !== call) return
      clip = URL.createObjectURL(audio)
      player.src = clip
      player.hidden = false
    } catch {
      failed = !started.signal.aborted
    } finally {
      if (recording === started) {
        cancelRecording()
        refresh()
        if (failed && dialog.open) message.textContent = 'This device could not record a soundcheck.'
      }
    }
  })

  return {
    open(opener: HTMLElement): void {
      const current = hooks.call()
      if (dialog.open) return
      call = current
      anchor = opener
      const saved = hooks.threshold()
      enabled.checked = saved !== null
      threshold.value = String(saved ?? NOISE_GATE_DEFAULT_DB)
      setup.hidden = test.hidden = !!current
      testError = ''
      showThreshold()
      dialog.showModal()
      if (!current) void listInputs()
      refresh()
    },
    refresh,
  }
}
