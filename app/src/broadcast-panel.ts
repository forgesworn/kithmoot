import { xBroadcastSpace, youtubeBroadcastChannel, type BroadcastDestination } from '../../src/broadcast-consent.js'
import { explicitProgrammeOutput } from '../../src/programme-audio-output.js'

export type BroadcastOutput = { receiver: string; ticket: string; picture: string } | { deviceId: string }

interface PictureOption { value: string; label: string }
interface Notice {
  sending?: { run: string; picture: PictureOption }
  initialPicture?: string
  id: string
  destination: BroadcastDestination
  host: string
  own: boolean
  approved: number
  decision?: 'allow' | 'private'
  expiresAt?: number
  canStart: boolean
  phase: 'preparing' | 'connecting' | 'announced' | 'sending' | 'stopping'
}
interface Options {
  view(): { canPrepare: boolean; canRespond: boolean; notice?: Notice }
  prepare(destination: BroadcastDestination): Promise<void>
  respond(offer: string, action: 'allow' | 'private' | 'cancel'): Promise<void>
  pictures(offer: string, run?: string): PictureOption[]
  switchPicture(run: string, picture: string): void
  start(offer: string, output: BroadcastOutput): Promise<void>
  stop(): void
  error(error: unknown): string
  showFailure(message: string): void
}

export function installBroadcastPanel(options: Options) {
  const button = document.querySelector<HTMLButtonElement>('#studioBroadcast')!
  const xButton = document.querySelector<HTMLButtonElement>('#studioBroadcastX')!
  const dialog = document.querySelector<HTMLDialogElement>('#broadcastPreparation')!
  const form = document.querySelector<HTMLFormElement>('#broadcastPreparationForm')!
  const field = document.querySelector<HTMLInputElement>('#broadcastYouTubeChannel')!
  const submit = document.querySelector<HTMLButtonElement>('#broadcastPreparationSend')!
  const error = document.querySelector<HTMLElement>('#broadcastPreparationError')!
  const output = document.querySelector<HTMLDialogElement>('#broadcastOutput')!
  const outputForm = document.querySelector<HTMLFormElement>('#broadcastOutputForm')!
  const outputDestination = document.querySelector<HTMLElement>('#broadcastOutputDestination')!
  const outputPrivacy = document.querySelector<HTMLElement>('#broadcastOutputPrivacy')!
  const picture = document.querySelector<HTMLSelectElement>('#broadcastPicture')!
  const receiver = document.querySelector<HTMLInputElement>('#broadcastReceiver')!
  const ticket = document.querySelector<HTMLInputElement>('#broadcastReceiverTicket')!
  const outputError = document.querySelector<HTMLElement>('#broadcastOutputError')!
  const outputStart = document.querySelector<HTMLButtonElement>('#broadcastOutputStart')!
  const device = document.querySelector<HTMLSelectElement>('#broadcastAudioDevice')!
  const chooseDevice = document.querySelector<HTMLButtonElement>('#broadcastChooseAudioDevice')!
  const mediaDevices = navigator.mediaDevices as (MediaDevices & {
    selectAudioOutput?(): Promise<MediaDeviceInfo>
  }) | undefined
  const supportsAudioOutput = typeof HTMLMediaElement.prototype.setSinkId === 'function' && !!mediaDevices?.enumerateDevices
  let prepareX = false
  let outputFor: Notice | undefined
  let deviceQuery = 0
  let startError = ''
  let busy = false
  let responseError = ''
  let shownOffer: string | undefined
  let expiry: ReturnType<typeof setTimeout> | undefined

  const notices = [...document.querySelectorAll<HTMLElement>('[data-broadcast-notice]')].map(element => {
    const details = document.createElement('span')
    details.className = 'broadcastDetails'
    const status = document.createElement('span')
    status.setAttribute('role', 'status')
    const destination = document.createElement('a')
    destination.target = '_blank'
    destination.rel = 'noopener noreferrer'
    const coverage = document.createElement('span')
    coverage.setAttribute('role', 'status')
    const feedback = document.createElement('span')
    feedback.setAttribute('role', 'status')
    details.append(status, destination, coverage, feedback)
    const allow = document.createElement('button')
    allow.type = 'button'
    allow.className = 'primary'
    allow.textContent = 'Allow this device'
    const privacy = document.createElement('button')
    privacy.type = 'button'
    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.textContent = 'Cancel broadcast request'
    const start = document.createElement('button')
    start.type = 'button'
    start.className = 'primary'
    start.textContent = 'Go live…'
    const change = document.createElement('button')
    change.type = 'button'
    change.textContent = 'Switch picture…'
    change.setAttribute('aria-haspopup', 'dialog')
    const stop = document.createElement('button')
    stop.type = 'button'
    stop.textContent = 'Stop broadcast'
    element.append(details, allow, privacy, cancel, start, change, stop)
    allow.addEventListener('click', () => void respond('allow', status))
    privacy.addEventListener('click', () => void respond('private', status))
    cancel.addEventListener('click', () => void respond('cancel', status))
    start.addEventListener('click', () => openOutput(false))
    change.addEventListener('click', () => openOutput(true))
    stop.addEventListener('click', () => { options.stop(); status.focus({ preventScroll: true }) })
    status.tabIndex = -1
    return { element, status, destination, coverage, feedback, allow, privacy, cancel, start, change, stop }
  })

  function refreshPictures(notice: Notice, selected = picture.value): void {
    if (notice.sending) text(outputPrivacy, `Current picture · ${notice.sending.picture.label}`)
    const choices = [{ value: '', label: 'Choose a picture' }, ...options.pictures(notice.id, notice.sending?.run)]
    if (choices.length !== picture.options.length || choices.some(({ value, label }, i) =>
      picture.options[i]?.value !== value || picture.options[i]?.text !== label)) {
      picture.replaceChildren(...choices.map(({ label, value }) => new Option(label, value)))
    }
    // Never substitute another presenter or gallery when the selected share ends.
    picture.value = choices.some(option => option.value === selected) ? selected : ''
    if (selected && !picture.value) text(outputError, 'That screen is unavailable. Choose another picture.')
    outputStart.disabled = !picture.value || picture.value === notice.sending?.picture.value
  }

  function openOutput(switching: boolean): void {
    const notice = options.view().notice
    if (!notice || (switching ? !notice.sending : !notice.canStart)) return
    outputForm.reset()
    startError = ''
    text(outputError, '')
    outputFor = notice
    output.classList.toggle('switchingPicture', switching)
    const x = notice.destination.xSpace
    document.querySelector<HTMLElement>('#broadcastPictureFields')!.hidden = picture.disabled = !!x
    document.querySelector<HTMLElement>('#broadcastReceiverFields')!.hidden = receiver.disabled = ticket.disabled = !!x || switching
    document.querySelector<HTMLElement>('#broadcastAudioFields')!.hidden = device.disabled = !x
    chooseDevice.hidden = !x || !mediaDevices?.selectAudioOutput
    text(document.querySelector('#broadcastOutputTitle')!, x ? 'Send audio to X Spaces' : switching ? 'Switch picture' : 'Go live')
    text(outputDestination, x ? `X Space ${x}` : `YouTube channel ${notice.destination.youtubeChannel}`)
    if (!switching) text(outputPrivacy, x ? 'Only approved microphones are sent. If a device withdraws or loses its connection, the feed stops.'
      : 'Only approved devices can appear. If one withdraws or loses its connection, the feed stops.')
    text(outputStart, x ? 'Send audio' : switching ? 'Switch picture' : 'Start broadcast')
    outputStart.disabled = true
    if (!x) refreshPictures(notice, notice.sending?.picture.value ?? notice.initialPicture ?? '')
    output.showModal()
    if (x) {
      device.replaceChildren(new Option('Select an audio output', ''))
      void refreshDevices()
      device.focus()
    } else if (switching || !picture.value) picture.focus()
    else receiver.focus()
  }

  function text(element: HTMLElement, value: string): void {
    if (element.textContent !== value) element.textContent = value
  }

  async function refreshDevices(selected = device.value): Promise<void> {
    if (!output.open || !outputFor?.destination.xSpace) return
    const query = ++deviceQuery
    try {
      const devices = await mediaDevices?.enumerateDevices() ?? []
      if (!output.open || query !== deviceQuery) return
      const available = devices.filter(item => item.kind === 'audiooutput' && item.label && explicitProgrammeOutput(item.deviceId))
      device.replaceChildren(new Option('Select an audio output', ''), ...available.map(item => new Option(item.label, item.deviceId)))
      device.value = available.some(item => item.deviceId === selected) ? selected : ''
      outputStart.disabled = !supportsAudioOutput || !device.value
      text(outputError, !supportsAudioOutput ? 'Use a browser that supports selecting an audio output.'
        : available.length || !chooseDevice.hidden ? '' : 'Connect the audio interface and allow access to audio devices in your browser.')
    } catch (reason) {
      if (!output.open || query !== deviceQuery) return
      device.replaceChildren(new Option('Select an audio output', ''))
      outputStart.disabled = true
      text(outputError, options.error(reason))
    }
  }

  function refresh(): void {
    const { canPrepare, canRespond, notice } = options.view()
    button.hidden = !canPrepare && !notice?.own
    xButton.hidden = !canPrepare
    button.disabled = xButton.disabled = busy
    submit.disabled = busy || (prepareX && !supportsAudioOutput)
    text(button, notice?.own ? 'View broadcast request' : 'Prepare YouTube broadcast…')
    if (!canPrepare && dialog.open) dialog.close()
    if (output.open) {
      const switching = outputFor?.sending
      if (!notice || notice.id !== outputFor?.id || (switching ? notice.sending?.run !== switching.run : !notice.canStart)) output.close()
      else if (!notice.destination.xSpace) refreshPictures(notice)
    }
    if (shownOffer !== notice?.id) {
      responseError = ''
      startError = ''
      shownOffer = notice?.id
    }
    clearTimeout(expiry)
    if (notice?.expiresAt !== undefined) expiry = setTimeout(refresh, Math.max(50, notice.expiresAt * 1000 - Date.now()))
    for (const { element, status, destination, coverage, feedback, allow, privacy, cancel, start, change, stop } of notices) {
      element.hidden = !notice
      if (!notice) continue
      const preparing = notice.phase === 'preparing'
      const x = notice.destination.xSpace
      const service = x ? 'X Spaces audio' : 'YouTube broadcast'
      const summary = notice.decision === 'allow' ? 'You’ve allowed this device for the broadcast.'
        : notice.decision === 'private' ? 'This device will stay private.'
          : notice.own ? `Your ${service} request` : `${notice.host} is preparing ${x ? service : `a ${service}`}.`
      const count = `${notice.approved} ${notice.approved === 1 ? 'device has' : 'devices have'} agreed.`
      const liveStatus = notice.phase === 'connecting' ? 'Connecting the broadcast…'
        : notice.phase === 'sending' ? x ? 'Sending approved microphones to the selected audio output.' : 'Sending programme to the receiver.'
          : notice.phase === 'stopping' ? 'Finishing the broadcast…' : `${notice.host} has started a broadcast session.`
      text(status, preparing ? notice.own ? `${summary} ${count} Media stays in the call while you prepare.` : summary
        : `${liveStatus} ${notice.decision === 'allow' ? 'You’ve allowed this device.' : 'This device stays private.'}`)
      const href = x ?? `https://www.youtube.com/channel/${notice.destination.youtubeChannel}`
      if (destination.href !== href) destination.href = href
      text(destination, x ? `X Space ${x.slice(x.lastIndexOf('/') + 1)}` : `YouTube channel ${notice.destination.youtubeChannel}`)
      const permissionHint = !preparing || notice.decision ? '' : x ? 'Allow microphone audio from this device in this public X Space.'
        : 'Allow your name and any mic, camera or screen share from this device to appear in a possibly public stream.'
      change.hidden = !notice.sending
      text(coverage, notice.sending ? `Picture · ${notice.sending.picture.label}` : preparing && notice.own && !notice.approved ? `${permissionHint} A device must allow its media before you can go live.`.trim() : permissionHint)
      text(feedback, responseError || startError)
      allow.hidden = !preparing || !!notice.decision
      privacy.hidden = notice.decision === 'private'
      text(privacy, notice.decision === 'allow' ? 'Withdraw permission' : 'Keep this device private')
      cancel.hidden = !notice.own || !preparing
      start.hidden = !notice.own || !preparing
      start.disabled = busy || !notice.canStart
      text(start, x ? 'Choose broadcast audio output…' : 'Go live…')
      stop.hidden = !notice.own || preparing || notice.phase === 'announced'
      stop.disabled = notice.phase === 'stopping'
      text(stop, notice.phase === 'connecting' ? 'Cancel broadcast' : x ? 'Stop X Spaces audio' : 'Stop broadcast')
      allow.disabled = cancel.disabled = busy || !canRespond
      privacy.disabled = busy || (preparing && !canRespond)
    }
  }

  async function respond(action: 'allow' | 'private' | 'cancel', status: HTMLElement): Promise<void> {
    const { notice, canRespond } = options.view()
    if (!notice || busy || (!canRespond && !(action === 'private' && notice.phase !== 'preparing'))) return
    busy = true
    responseError = ''
    refresh()
    try {
      await options.respond(notice.id, action)
      if (action !== 'cancel') status.focus({ preventScroll: true })
      else {
        const returnButton = document.querySelectorAll<HTMLButtonElement>('#callExtras, #callDockBack, #callChatBarReturn')
        const visible = [...returnButton].find(candidate => candidate.offsetParent)
        visible?.focus({ preventScroll: true })
      }
    } catch (reason) {
      if (shownOffer === notice.id) responseError = options.error(reason)
      status.focus({ preventScroll: true })
    } finally {
      busy = false
      refresh()
    }
  }

  window.addEventListener('online', refresh)
  window.addEventListener('offline', refresh)
  function openPreparation(x: boolean): void {
    if (!options.view().canPrepare || busy) return
    prepareX = x
    form.reset()
    submit.disabled = x && !supportsAudioOutput
    error.textContent = submit.disabled ? 'Open KithMoot on a device and browser that can select a separate audio output.' : ''
    text(document.querySelector('#broadcastPreparationTitle')!, x ? 'Prepare X Spaces audio' : 'Prepare YouTube broadcast')
    text(document.querySelector('#broadcastPreparationIntro')!, x ? 'Ask before sending microphones from this call to a public X Space. Audio stays in the call while you prepare.'
      : 'Ask people in this call for permission to include their media in a possibly public broadcast. Media stays in the call while you prepare.')
    text(document.querySelector('#broadcastAddressLabel')!, x ? 'X Space link' : 'YouTube channel URL or channel ID')
    text(document.querySelector('#broadcastChannelHint')!, x ? 'Copy the link from the Space you host on your phone.' : 'Use the channel ID beginning with UC, or its youtube.com/channel/ address.')
    dialog.showModal()
    field.focus()
  }
  button.addEventListener('click', () => {
    const view = options.view()
    if (view.notice?.own) {
      document.querySelector<HTMLDialogElement>('#callStudio')?.close()
      notices.find(({ element }) => element.offsetParent)?.status.focus()
    } else openPreparation(false)
  })
  xButton.addEventListener('click', () => openPreparation(true))
  document.querySelector('#broadcastPreparationCancel')!.addEventListener('click', () => dialog.close())
  document.querySelector('#broadcastOutputCancel')!.addEventListener('click', () => output.close())
  output.addEventListener('close', () => { ticket.value = ''; picture.replaceChildren(); outputFor = undefined; deviceQuery++ })
  picture.addEventListener('change', () => {
    text(outputError, '')
    const notice = options.view().notice
    if (notice && notice.id === outputFor?.id) refreshPictures(notice)
  })
  mediaDevices?.addEventListener('devicechange', () => void refreshDevices())
  device.addEventListener('change', () => { outputStart.disabled = !supportsAudioOutput || !explicitProgrammeOutput(device.value) })
  chooseDevice.addEventListener('click', async () => {
    const offer = outputFor
    try {
      const chosen = await mediaDevices?.selectAudioOutput?.()
      if (output.open && offer === outputFor && chosen) await refreshDevices(chosen.deviceId)
    } catch (reason) {
      if (output.open && offer === outputFor) text(outputError, options.error(reason))
    }
  })
  outputForm.addEventListener('submit', event => {
    event.preventDefault()
    const notice = options.view().notice
    if (!notice || notice.id !== outputFor?.id || busy) return
    if (outputFor.sending) {
      if (notice.sending?.run !== outputFor.sending.run || !picture.value) return
      try {
        options.switchPicture(outputFor.sending.run, picture.value)
        output.close()
      } catch (reason) { text(outputError, options.error(reason)) }
      return
    }
    if (!notice.canStart) return
    if (notice.destination.xSpace && !explicitProgrammeOutput(device.value)) return
    text(outputError, '')
    startError = ''
    const route = notice.destination.xSpace ? { deviceId: device.value } : { receiver: receiver.value.trim(), ticket: ticket.value.trim(), picture: picture.value }
    void options.start(notice.id, route).catch(reason => {
      if (reason instanceof DOMException && reason.name === 'AbortError') return
      if (output.open) text(outputError, options.error(reason))
      else {
        startError = options.error(reason)
        refresh()
        options.showFailure(startError)
      }
    })
  })
  field.addEventListener('input', () => { error.textContent = '' })
  form.addEventListener('submit', event => {
    event.preventDefault()
    if (busy || submit.disabled || !options.view().canPrepare) return
    const address = prepareX ? xBroadcastSpace(field.value) : youtubeBroadcastChannel(field.value)
    if (!address) {
      error.textContent = prepareX ? 'Enter an x.com/i/spaces/ link.' : 'Enter a YouTube channel ID or its youtube.com/channel/ address.'
      field.focus()
      return
    }
    busy = submit.disabled = true
    error.textContent = ''
    void options.prepare(prepareX ? { xSpace: address } : { youtubeChannel: address }).then(() => {
      dialog.close()
      document.querySelector<HTMLDialogElement>('#callStudio')?.close()
      notices.find(({ element }) => element.offsetParent)?.status.focus()
    }).catch(reason => {
      error.textContent = options.error(reason)
    }).finally(() => {
      busy = submit.disabled = false
      refresh()
    })
  })

  return { refresh }
}
