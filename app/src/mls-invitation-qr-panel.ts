import { decode } from '@forgesworn/qr'
import { InvitationQrScan, invitationQrFrames } from './mls-invitation-qr.js'
import { renderQr } from './qr.js'

/** A single local camera or display, scoped to the foreground room panel. */
export function installInvitationQr(dialog: HTMLDialogElement): () => void {
  const doc = dialog.ownerDocument
  const field = (kind: string) => dialog.querySelector<HTMLTextAreaElement>('[data-private-' + kind + ']')!
  const sheet = doc.createElement('dialog')
  sheet.className = 'profileSettings'
  sheet.setAttribute('aria-label', 'Private codes')
  sheet.innerHTML = `<h3></h3>
    <div>Check the other person and device in person. Keep both screens private. A scan alone cannot confirm identity.</div>
    <div data-progress role="status"></div>
    <canvas hidden aria-label="Private transfer code" style="max-width:100%;height:auto"></canvas>
    <video hidden playsinline muted style="max-width:100%;max-height:50vh"></video>
    <div><button type="button" data-play>Pause</button><button type="button" data-next>Next code</button>
    <button type="button" data-stop>Close</button></div>`
  dialog.append(sheet)
  const canvas = sheet.querySelector('canvas')!
  const video = sheet.querySelector('video')!
  const play = sheet.querySelector<HTMLButtonElement>('[data-play]')!
  const next = sheet.querySelector<HTMLButtonElement>('[data-next]')!
  const progress = sheet.querySelector<HTMLElement>('[data-progress]')!
  let generation = 0
  let timer: ReturnType<typeof setInterval> | undefined
  let camera: MediaStream | undefined
  let scan: InvitationQrScan | undefined
  function stop() {
    generation++
    doc.removeEventListener('visibilitychange', onVisibility)
    clearInterval(timer)
    camera?.getTracks().forEach(track => track.stop())
    camera = undefined
    scan?.close()
    scan = undefined
    video.srcObject = null
    video.hidden = canvas.hidden = play.hidden = next.hidden = true
    canvas.width = canvas.height = 0
    play.onclick = next.onclick = null
    if (sheet.open) sheet.close()
  }
  function onVisibility() { if (doc.visibilityState !== 'visible') stop() }
  sheet.querySelector<HTMLButtonElement>('[data-stop]')!.onclick = stop
  sheet.oncancel = event => { event.preventDefault(); stop() }
  dialog.addEventListener('close', stop)

  function open(kind: string, display: boolean) {
    stop()
    if (!dialog.open || doc.visibilityState !== 'visible') return
    const current = generation
    const output = field(kind)
    const invitation = kind === 'response' ? field('invitation').value : undefined
    const alive = () => current === generation && dialog.open && sheet.open && doc.visibilityState === 'visible'
    sheet.querySelector('h3')!.textContent = (display ? 'Show ' : 'Scan ') + kind
    progress.textContent = ''
    doc.addEventListener('visibilitychange', onVisibility)
    sheet.showModal()
    function fail(reason: string) {
      if (current !== generation) return
      stop()
      dialog.querySelector<HTMLElement>('[data-status]')!.textContent = reason
    }
    if (display) {
      let frames: string[]
      try { frames = invitationQrFrames(output.value, invitation) } catch {
        fail('Check the private bytes. This transfer may be too large for codes.')
        return
      }
      let i = 0, playing = true
      const draw = () => {
        if (!alive()) return
        progress.textContent = 'Code ' + (i + 1) + ' of ' + frames.length
        void renderQr(canvas, frames[i], 512).then(() => {
          if (alive()) canvas.style.height = 'auto'
        }).catch(() => fail('Unable to display this code.'))
      }
      const advance = () => { i = (i + 1) % frames.length; draw() }
      canvas.hidden = false
      draw()
      if (frames.length > 1) {
        play.hidden = next.hidden = false
        play.textContent = 'Pause'
        play.onclick = () => { playing = !playing; play.textContent = playing ? 'Pause' : 'Play' }
        next.onclick = () => { playing = false; play.textContent = 'Play'; advance() }
        timer = setInterval(() => { if (playing) advance() }, 850)
      }
      return
    }

    const trusted = dialog.querySelector<HTMLInputElement>('[data-expected-inviter]')!.value.trim()
    if (kind === 'invitation' && !/^[0-9a-f]{64}$/.test(trusted)) {
      fail('Enter the inviter key independently before scanning.')
      return
    }
    try { scan = new InvitationQrScan(invitation) } catch {
      fail('Check the original invitation before scanning the response.')
      return
    }
    const context = canvas.getContext('2d', { willReadFrequently: true })
    const devices = doc.defaultView?.navigator.mediaDevices
    if (!devices?.getUserMedia || !context) { fail('Camera unavailable.'); return }
    progress.textContent = 'Point the camera at the other screen.'
    void devices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' } } }).then(async stream => {
      if (!alive()) { stream.getTracks().forEach(track => track.stop()); return }
      camera = stream
      video.hidden = false
      video.srcObject = stream
      await video.play()
      if (!alive()) return
      timer = setInterval(() => {
        if (!alive() || !scan || !video.videoWidth || !video.videoHeight) return
        try {
          const scale = Math.min(1, 1280 / Math.max(video.videoWidth, video.videoHeight))
          canvas.width = Math.round(video.videoWidth * scale)
          canvas.height = Math.round(video.videoHeight * scale)
          context.drawImage(video, 0, 0, canvas.width, canvas.height)
          const text = decode(context.getImageData(0, 0, canvas.width, canvas.height))?.text
          if (!text?.startsWith('VMI2:')) return
          const value = scan.read(text)
          if (value === undefined) {
            progress.textContent = 'Read ' + scan.received + ' of ' + scan.total + ' codes'
            return
          }
          stop()
          output.value = value
          output.dispatchEvent(new Event('input', { bubbles: true }))
          dialog.querySelector<HTMLElement>('[data-status]')!.textContent = 'Scan complete. Review the ' + kind + ' before continuing.'
        } catch { fail('Codes do not match. Start a new scan with the intended person.') }
      }, 180)
    }).catch(() => fail('Camera unavailable. Check permission before trying again.'))
  }
  for (const kind of ['invitation', 'response']) {
    const container = doc.createElement('div')
    for (const display of [true, false]) {
      const button = doc.createElement('button')
      button.type = 'button'
      button.textContent = (display ? 'Show ' : 'Scan ') + kind + ' codes'
      button.onclick = () => open(kind, display)
      container.append(button)
    }
    field(kind).closest('label')!.after(container)
  }
  field('invitation').addEventListener('input', () => { field('response').value = '' })
  return stop
}
