import { youtubeBroadcastChannel } from '../../src/broadcast-consent.js'

interface Notice {
  id: string
  youtubeChannel: string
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
  prepare(channel: string): Promise<void>
  respond(offer: string, action: 'allow' | 'private' | 'cancel'): Promise<void>
  start(offer: string, receiver: string, ticket: string): Promise<void>
  stop(): void
  error(error: unknown): string
  showFailure(message: string): void
}

export function installBroadcastPanel(options: Options) {
  const button = document.querySelector<HTMLButtonElement>('#studioBroadcast')!
  const dialog = document.querySelector<HTMLDialogElement>('#broadcastPreparation')!
  const form = document.querySelector<HTMLFormElement>('#broadcastPreparationForm')!
  const field = document.querySelector<HTMLInputElement>('#broadcastYouTubeChannel')!
  const submit = document.querySelector<HTMLButtonElement>('#broadcastPreparationSend')!
  const error = document.querySelector<HTMLElement>('#broadcastPreparationError')!
  const output = document.querySelector<HTMLDialogElement>('#broadcastOutput')!
  const outputForm = document.querySelector<HTMLFormElement>('#broadcastOutputForm')!
  const outputDestination = document.querySelector<HTMLElement>('#broadcastOutputDestination')!
  const receiver = document.querySelector<HTMLInputElement>('#broadcastReceiver')!
  const ticket = document.querySelector<HTMLInputElement>('#broadcastReceiverTicket')!
  const outputError = document.querySelector<HTMLElement>('#broadcastOutputError')!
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
    const stop = document.createElement('button')
    stop.type = 'button'
    stop.textContent = 'Stop broadcast'
    element.append(details, allow, privacy, cancel, start, stop)
    allow.addEventListener('click', () => void respond('allow', status))
    privacy.addEventListener('click', () => void respond('private', status))
    cancel.addEventListener('click', () => void respond('cancel', status))
    start.addEventListener('click', () => {
      const notice = options.view().notice
      if (!notice?.canStart) return
      outputForm.reset()
      startError = ''
      text(outputError, '')
      text(outputDestination, `YouTube channel ${notice.youtubeChannel}`)
      output.showModal()
      receiver.focus()
    })
    stop.addEventListener('click', () => { options.stop(); status.focus({ preventScroll: true }) })
    status.tabIndex = -1
    return { element, status, destination, coverage, feedback, allow, privacy, cancel, start, stop }
  })

  function text(element: HTMLElement, value: string): void {
    if (element.textContent !== value) element.textContent = value
  }

  function refresh(): void {
    const { canPrepare, canRespond, notice } = options.view()
    button.hidden = !canPrepare && !notice?.own
    button.disabled = busy
    text(button, notice?.own ? 'View broadcast request' : 'Prepare YouTube broadcast…')
    if (!canPrepare && dialog.open) dialog.close()
    if (!notice?.canStart && output.open) output.close()
    if (shownOffer !== notice?.id) {
      responseError = ''
      startError = ''
      shownOffer = notice?.id
    }
    clearTimeout(expiry)
    if (notice?.expiresAt !== undefined) expiry = setTimeout(refresh, Math.max(50, notice.expiresAt * 1000 - Date.now()))
    for (const { element, status, destination, coverage, feedback, allow, privacy, cancel, start, stop } of notices) {
      element.hidden = !notice
      if (!notice) continue
      const preparing = notice.phase === 'preparing'
      const summary = notice.decision === 'allow' ? 'You’ve allowed this device for the broadcast.'
        : notice.decision === 'private' ? 'This device will stay private.'
          : notice.own ? 'Your YouTube broadcast request' : `${notice.host} is preparing a YouTube broadcast.`
      const count = `${notice.approved} ${notice.approved === 1 ? 'device has' : 'devices have'} agreed.`
      const liveStatus = notice.phase === 'connecting' ? 'Connecting the broadcast…'
        : notice.phase === 'sending' ? 'Sending programme to the receiver.'
          : notice.phase === 'stopping' ? 'Finishing the broadcast…' : `${notice.host} has started a broadcast session.`
      text(status, preparing ? notice.own ? `${summary} ${count} Media stays in the call while you prepare.` : summary
        : `${liveStatus} ${notice.decision === 'allow' ? 'You’ve allowed this device.' : 'This device stays private.'}`)
      const href = `https://www.youtube.com/channel/${notice.youtubeChannel}`
      if (destination.href !== href) destination.href = href
      text(destination, `YouTube channel ${notice.youtubeChannel}`)
      const permissionHint = !preparing || notice.decision ? '' : 'Allow your name and any mic, camera or screen share from this device to appear in a possibly public stream.'
      text(coverage, preparing && notice.own && !notice.approved ? `${permissionHint} A device must allow its media before you can go live.`.trim() : permissionHint)
      text(feedback, responseError || startError)
      allow.hidden = !preparing || !!notice.decision
      privacy.hidden = notice.decision === 'private'
      text(privacy, notice.decision === 'allow' ? 'Withdraw permission' : 'Keep this device private')
      cancel.hidden = !notice.own || !preparing
      start.hidden = !notice.own || !preparing
      start.disabled = busy || !notice.canStart
      stop.hidden = !notice.own || preparing || notice.phase === 'announced'
      stop.disabled = notice.phase === 'stopping'
      text(stop, notice.phase === 'connecting' ? 'Cancel broadcast' : 'Stop broadcast')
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
  button.addEventListener('click', () => {
    const view = options.view()
    if (view.notice?.own) {
      document.querySelector<HTMLDialogElement>('#callStudio')?.close()
      notices.find(({ element }) => element.offsetParent)?.status.focus()
    } else if (view.canPrepare && !busy) {
      form.reset()
      error.textContent = ''
      dialog.showModal()
      field.focus()
    }
  })
  document.querySelector('#broadcastPreparationCancel')!.addEventListener('click', () => dialog.close())
  document.querySelector('#broadcastOutputCancel')!.addEventListener('click', () => output.close())
  output.addEventListener('close', () => { ticket.value = '' })
  outputForm.addEventListener('submit', event => {
    event.preventDefault()
    const notice = options.view().notice
    if (!notice?.canStart || busy) return
    text(outputError, '')
    startError = ''
    void options.start(notice.id, receiver.value.trim(), ticket.value.trim()).catch(reason => {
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
    if (busy || !options.view().canPrepare) return
    const channel = youtubeBroadcastChannel(field.value)
    if (!channel) {
      error.textContent = 'Enter a YouTube channel ID or its youtube.com/channel/ address.'
      field.focus()
      return
    }
    busy = submit.disabled = true
    error.textContent = ''
    void options.prepare(channel).then(() => {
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
