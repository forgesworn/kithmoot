import { finding, type Finding, type MediaCheck } from './diagnostics.js'

type Options = {
  controls: HTMLElement
  signal: AbortSignal
  update(result: Finding): void
  selected?(id?: string): string | undefined
  openSettings?: () => Promise<boolean>
  permissionHelp: string
}

function button(label: string, action: () => void): HTMLButtonElement {
  const element = document.createElement('button')
  element.type = 'button'
  element.textContent = label
  element.onclick = action
  return element
}

export async function checkDiagnosticDevice(kind: MediaCheck, options: Options): Promise<void> {
  const { controls, signal, update } = options
  let stream: MediaStream | undefined, audio: AudioContext | undefined, video: HTMLVideoElement | undefined
  let meterTimer: ReturnType<typeof setInterval> | undefined
  let attempt = 0
  function stop(): void {
    attempt++
    clearInterval(meterTimer)
    stream?.getTracks().forEach(track => track.stop())
    stream = undefined
    if (video) { video.srcObject = null; video.remove(); video = undefined }
    if (audio) { void audio.close().catch(() => {}); audio = undefined }
  }
  signal.addEventListener('abort', stop, { once: true })

  function reportError(error: unknown): void {
    const name = error instanceof Error || error instanceof DOMException ? error.name : ''
    const permission = name === 'NotAllowedError' || name === 'SecurityError'
    const missing = name === 'NotFoundError' || name === 'OverconstrainedError'
    const busy = name === 'NotReadableError'
    const result = finding(kind, permission || missing || busy ? 'problem' : 'unknown',
      permission ? 'MEDIA_PERMISSION_BLOCKED' : missing ? 'SELECTED_DEVICE_UNAVAILABLE' : busy ? 'DEVICE_COULD_NOT_START' : 'DEVICE_CHECK_UNAVAILABLE',
      permission ? `KithMoot was denied access to the ${kind}.` : missing ? `The selected ${kind} isn’t available.`
        : busy ? `The ${kind} couldn’t start.` : `The ${kind} check couldn’t finish.`,
      permission ? options.permissionHelp : missing ? 'Connect the device or choose another one below.' : 'Close any other app using the device, then check again.')
    if (permission && options.openSettings) {
      const open = options.openSettings
      result.action = { label: 'Open device settings', run: async () => { await open() } }
    }
    update(result)
  }

  function choice(devices: MediaDeviceInfo[], id: string | undefined, change: (value: string) => void): void {
    const available = devices.filter(device => device.deviceId)
    if (!available.length) return
    const label = document.createElement('label')
    label.textContent = kind === 'sound' ? 'Sound output' : `Selected ${kind}`
    const select = document.createElement('select')
    for (const [index, device] of available.entries()) select.add(new Option(device.label || `${kind} ${index + 1}`, device.deviceId))
    if (id && !available.some(device => device.deviceId === id)) select.add(new Option('Unavailable device', id))
    select.value = id ?? available[0]!.deviceId
    select.onchange = () => change(select.value)
    label.append(select)
    controls.prepend(label)
  }

  async function capture(): Promise<void> {
    stop()
    controls.replaceChildren()
    const current = attempt
    const live = () => !signal.aborted && current === attempt
    const id = options.selected?.()
    const constraint = id ? { deviceId: { exact: id } } : true
    const media = navigator.mediaDevices
    const input = kind === 'microphone' ? 'audioinput' : 'videoinput'
    let devices: MediaDeviceInfo[] = []
    try {
      const captured = await media.getUserMedia(kind === 'microphone' ? { audio: constraint, video: false } : { video: constraint, audio: false })
      if (!live()) { captured.getTracks().forEach(track => track.stop()); return }
      stream = captured
      const track = captured.getTracks()[0]!
      track.addEventListener('ended', () => {
        if (!live()) return
        stop()
        controls.replaceChildren()
        update(finding(kind, 'problem', 'DEVICE_DISCONNECTED', `The ${kind} disconnected during the check.`, 'Connect it again or choose another device.'))
      }, { signal })
      devices = await media.enumerateDevices().catch(() => [])
      if (!live()) return
      choice(devices.filter(device => device.kind === input), track.getSettings().deviceId ?? id, selected => {
        options.selected?.(selected)
        void capture()
      })
      if (kind === 'camera') {
        const preview = video = document.createElement('video')
        preview.muted = true
        preview.playsInline = true
        preview.setAttribute('aria-label', 'Local camera preview')
        preview.srcObject = captured
        controls.append(preview)
        await preview.play()
        if (!live()) return
        confirm('I can see the picture', 'I can’t see a picture', heard => update(finding(kind, heard ? 'passed' : 'problem',
          heard ? 'CAMERA_CONFIRMED' : 'CAMERA_NO_PICTURE', heard ? 'You confirmed the camera picture.' : 'You couldn’t see a picture.',
          heard ? undefined : 'Check for a privacy cover or choose another camera, then check again.')))
        update(finding(kind, 'ready', 'CAMERA_AWAITING_CONFIRMATION', 'The camera preview opened.', 'Confirm whether you can see a clear picture.'))
      } else {
        const context = audio = new AudioContext()
        await context.resume()
        if (!live()) return
        const analyser = context.createAnalyser()
        analyser.fftSize = 256
        // Keep the analyser clocked without playing the microphone back.
        const silent = context.createGain()
        silent.gain.value = 0
        context.createMediaStreamSource(captured).connect(analyser).connect(silent).connect(context.destination)
        const samples = new Float32Array(analyser.fftSize)
        const meter = document.createElement('meter')
        meter.max = 1
        meter.setAttribute('aria-label', 'Local microphone level')
        controls.append(meter)
        update(finding(kind, 'unknown', 'MICROPHONE_NO_SIGNAL', 'The microphone opened. Speak to check whether it picks up sound.', 'If the meter stays still, check the mute switch or choose another microphone.'))
        let detected = false
        meterTimer = setInterval(() => {
          analyser.getFloatTimeDomainData(samples)
          const level = Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length)
          meter.value = Math.min(1, level * 4)
          if (detected || level < 0.008) return
          detected = true
          update(finding(kind, 'passed', 'MICROPHONE_SIGNAL_DETECTED', 'The microphone picked up sound on this device.'))
        }, 120)
      }
    } catch (error) {
      if (!live()) return
      stop()
      controls.replaceChildren()
      devices = await media?.enumerateDevices().catch(() => []) ?? []
      if (signal.aborted) return
      choice(devices.filter(device => device.kind === input), id, selected => { options.selected?.(selected); void capture() })
      reportError(error)
    }
  }

  function confirm(positive: string, negative: string, answer: (yes: boolean) => void): void {
    const box = document.createElement('div')
    box.className = 'diagnosticsActions'
    const complete = (yes: boolean) => {
      stop()
      box.remove()
      answer(yes)
    }
    const yes = button(positive, () => complete(true))
    yes.className = 'primary'
    box.append(yes, button(negative, () => complete(false)))
    controls.append(box)
  }

  if (signal.aborted) return
  if (kind !== 'sound') { await capture(); return }
  // The call uses the system output. Use the same output for the test.
  try {
    const context = audio = new AudioContext()
    await context.resume()
    if (signal.aborted) return
    const tone = context.createOscillator()
    const volume = context.createGain()
    const now = context.currentTime
    tone.frequency.value = 523.25
    volume.gain.setValueAtTime(0, now)
    volume.gain.linearRampToValueAtTime(0.15, now + 0.05)
    volume.gain.linearRampToValueAtTime(0, now + 0.55)
    tone.connect(volume).connect(context.destination)
    tone.start(now)
    tone.stop(now + 0.6)
    tone.onended = () => { if (audio === context) { audio = undefined; void context.close().catch(() => {}) } }
    confirm('I heard it', 'I didn’t hear it', heard => {
      const result = finding(kind, heard ? 'passed' : 'problem',
        heard ? 'SOUND_CONFIRMED' : 'SOUND_NOT_HEARD', heard ? 'You heard the test sound.' : 'You didn’t hear the test sound.',
        heard ? undefined : 'Turn up the volume and choose the right output in your device’s sound settings, then check again.')
      if (!heard && options.openSettings) {
        result.action = { label: 'Open sound settings', run: async () => { await options.openSettings?.() } }
      }
      update(result)
    })
    update(finding(kind, 'ready', 'SOUND_AWAITING_CONFIRMATION', 'Did you hear the test sound?'))
  } catch (error) {
    if (!signal.aborted) reportError(error)
  }
}
