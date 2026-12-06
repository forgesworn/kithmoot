import { NOISE_GATE_DEFAULT_DB, NOISE_GATE_MAX_DB, NOISE_GATE_MIN_DB } from '../../src/noise-gate.js'
import type { MicInputMeter, MicPipeline } from './voice-pipeline.js'

interface Hooks {
  call(): string | undefined
  microphone(): MicPipeline | undefined
  live(): boolean
  threshold(): number | null
  setThreshold(threshold: number | null): void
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
  let anchor: HTMLElement | undefined
  let call: string | undefined
  let watched: MicPipeline | undefined
  let inProgress = false
  let run = 0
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
    if (!dialog.open || !watched || !hooks.live() || hooks.call() !== call) return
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
    if (hooks.call() !== call) { dialog.close(); return }
    const pipeline = hooks.microphone()
    const live = pipeline && !pipeline.state.blocked && hooks.live()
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
      message.textContent = live ? 'Live meter unavailable on this device.' : 'Turn on your microphone to hear a soundcheck.'
    }
    soundcheck.disabled = !watched || inProgress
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
    hooks.setThreshold(enabled.checked ? threshold.valueAsNumber : null)
  }

  enabled.addEventListener('change', setThreshold)
  threshold.addEventListener('input', setThreshold)
  dialog.addEventListener('close', () => {
    run++
    watched?.watchInput()
    watched = undefined
    clearClip()
    message.textContent = ''
    inProgress = false
    soundcheck.textContent = 'Record a soundcheck'
    if (anchor?.isConnected) anchor.focus({ preventScroll: true })
    anchor = undefined
    call = undefined
  })
  soundcheck.addEventListener('click', async () => {
    if (!watched || inProgress) return
    const pipeline = watched
    const started = ++run
    clearClip()
    message.textContent = ''
    inProgress = true
    soundcheck.disabled = true
    soundcheck.textContent = 'Recording soundcheck…'
    try {
      const audio = await pipeline.preview()
      if (run !== started || !dialog.open || watched !== pipeline || hooks.call() !== call) return
      clip = URL.createObjectURL(audio)
      player.src = clip
      player.hidden = false
    } catch {
      if (run === started && dialog.open) message.textContent = 'This device could not record a soundcheck.'
    } finally {
      if (run === started) {
        inProgress = false
        soundcheck.textContent = 'Record a soundcheck'
        refresh()
      }
    }
  })

  return {
    open(opener: HTMLElement): void {
      const current = hooks.call()
      if (!current || dialog.open) return
      call = current
      anchor = opener
      const saved = hooks.threshold()
      enabled.checked = saved !== null
      threshold.value = String(saved ?? NOISE_GATE_DEFAULT_DB)
      showThreshold()
      dialog.showModal()
      refresh()
    },
    refresh,
  }
}
