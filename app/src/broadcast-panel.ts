import { youtubeBroadcastChannel } from '../../src/broadcast-consent.js'

interface Notice {
  id: string
  youtubeChannel: string
  host: string
  own: boolean
  approved: number
  decision?: 'allow' | 'private'
  expiresAt: number
}
interface Options {
  view(): { canPrepare: boolean; canRespond: boolean; notice?: Notice }
  prepare(channel: string): Promise<void>
  respond(offer: string, action: 'allow' | 'private' | 'cancel'): Promise<void>
  error(error: unknown): string
}

export function installBroadcastPanel(options: Options) {
  const button = document.querySelector<HTMLButtonElement>('#studioBroadcast')!
  const dialog = document.querySelector<HTMLDialogElement>('#broadcastPreparation')!
  const form = document.querySelector<HTMLFormElement>('#broadcastPreparationForm')!
  const field = document.querySelector<HTMLInputElement>('#broadcastYouTubeChannel')!
  const submit = document.querySelector<HTMLButtonElement>('#broadcastPreparationSend')!
  const error = document.querySelector<HTMLElement>('#broadcastPreparationError')!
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
    element.append(details, allow, privacy, cancel)
    allow.addEventListener('click', () => void respond('allow', status))
    privacy.addEventListener('click', () => void respond('private', status))
    cancel.addEventListener('click', () => void respond('cancel', status))
    status.tabIndex = -1
    return { element, status, destination, coverage, feedback, allow, privacy, cancel }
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
    if (shownOffer !== notice?.id) {
      responseError = ''
      shownOffer = notice?.id
    }
    clearTimeout(expiry)
    if (notice) expiry = setTimeout(refresh, Math.max(50, notice.expiresAt * 1000 - Date.now()))
    for (const { element, status, destination, coverage, feedback, allow, privacy, cancel } of notices) {
      element.hidden = !notice
      if (!notice) continue
      const summary = notice.decision === 'allow' ? 'You’ve allowed this device for the broadcast.'
        : notice.decision === 'private' ? 'This device will stay private.'
          : notice.own ? 'Your YouTube broadcast request' : `${notice.host} is preparing a YouTube broadcast.`
      const count = `${notice.approved} ${notice.approved === 1 ? 'device has' : 'devices have'} agreed.`
      text(status, notice.own ? `${summary} ${count} Media stays in the call while you prepare.` : summary)
      const href = `https://www.youtube.com/channel/${notice.youtubeChannel}`
      if (destination.href !== href) destination.href = href
      text(destination, `YouTube channel ${notice.youtubeChannel}`)
      text(coverage, notice.decision ? '' : 'Allow your name and any mic, camera or screen share from this device to appear in a possibly public stream.')
      text(feedback, responseError)
      allow.hidden = !!notice.decision
      privacy.hidden = notice.decision === 'private'
      text(privacy, notice.decision === 'allow' ? 'Withdraw permission' : 'Keep this device private')
      cancel.hidden = !notice.own
      allow.disabled = privacy.disabled = cancel.disabled = busy || !canRespond
    }
  }

  async function respond(action: 'allow' | 'private' | 'cancel', status: HTMLElement): Promise<void> {
    const { notice, canRespond } = options.view()
    if (!notice || !canRespond || busy) return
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
