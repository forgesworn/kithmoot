import { MAX_CHAT_TEXT_LENGTH, type ChatMessage, type SendOptions } from '../../src/chat.js'
import { EpochRefusedError } from '../../src/epoch.js'
import { compareMessages } from '../../src/message-order.js'
import { refKey, refOf } from '../../src/messages.js'
import { connectNearbyRoom, NearbyPublicationUnconfirmed, type ConnectNearbyRoomOptions } from '../../src/nearby-room.js'
import { createPoll } from './chat-poll-ui.js'
import { renderSavedMessages } from './saved-chat-reader.js'
import './nearby-chat.css'

type NearbyRoom = ConnectNearbyRoomOptions['room']
type NearbyConnection = Awaited<ReturnType<typeof connectNearbyRoom>>

export function nearbyChatAvailable(): boolean {
  const policy = (document as Document & { featurePolicy?: { allowsFeature(name: string): boolean } }).featurePolicy
  const desktop = window.kithmootDesktop
  return 'bluetooth' in navigator && (policy?.allowsFeature('bluetooth') ?? true) && (!desktop || !!desktop.nearbyBluetooth)
}

export function openNearbyChat({ title, prepare, valid, copy }: {
  title: string
  prepare(): Promise<NearbyRoom>
  valid(): boolean
  copy(text: string): Promise<boolean>
}): () => void {
  const lifecycle = new AbortController()
  const { signal } = lifecycle
  let room: NearbyRoom | undefined
  let connection: NearbyConnection | undefined
  let unwatch: (() => void) | undefined
  let expiry: ReturnType<typeof setTimeout> | undefined
  const sent = new Map<string, ChatMessage>()
  const pendingVotes = new Map<string, { message: ChatMessage; option: number }>()
  const desktopPicker = window.kithmootDesktop?.nearbyBluetooth

  const dialog = document.createElement('dialog')
  dialog.className = 'nearbyChat'
  dialog.setAttribute('aria-labelledby', 'nearbyChatTitle')
  const heading = document.createElement('h2')
  heading.id = 'nearbyChatTitle'
  heading.textContent = title + ' · Nearby Bluetooth'
  const status = document.createElement('p')
  status.setAttribute('role', 'status')
  status.textContent = 'Checking saved room access…'
  const choose = document.createElement('button')
  choose.type = 'button'
  choose.textContent = desktopPicker ? 'Scan for nearby devices' : 'Choose nearby device'
  choose.disabled = true
  const closeButton = document.createElement('button')
  closeButton.type = 'button'
  closeButton.textContent = 'Close Nearby'
  closeButton.onclick = () => dialog.close()
  const actions = document.createElement('div')
  actions.className = 'nearbyChatActions'
  actions.append(choose, closeButton)
  const devices = document.createElement('ul')
  devices.className = 'nearbyChatDevices'
  devices.setAttribute('aria-label', 'Nearby Bluetooth devices')
  devices.hidden = true
  const log = document.createElement('div')
  log.className = 'nearbyChatLog'
  log.setAttribute('role', 'log')
  log.setAttribute('aria-label', 'Nearby messages')
  log.hidden = true
  const form = document.createElement('form')
  form.hidden = true
  const input = document.createElement('textarea')
  input.setAttribute('aria-label', 'Nearby message')
  input.maxLength = MAX_CHAT_TEXT_LENGTH
  input.required = true
  const send = document.createElement('button')
  send.type = 'submit'
  send.textContent = 'Send'
  const poll = document.createElement('button')
  poll.type = 'button'
  poll.textContent = 'Create a poll'
  form.append(input, send, poll)

  function stop() {
    lifecycle.abort()
    clearTimeout(expiry)
    unwatch?.()
    unwatch = undefined
    if (connection) void connection.close().catch(() => {})
    connection = undefined
    room = undefined
    sent.clear()
    pendingVotes.clear()
  }
  function close() {
    stop()
    dialog.close()
  }
  function paint() {
    if (!connection || signal.aborted) return
    if (!valid()) return close()
    const { session } = connection
    const messages = session.chat.messages()
    const received = new Set(messages.map(message => refKey(refOf(message))))
    for (const message of messages) {
      if (message.participant !== session.participant || message.poll?.kind !== 'vote') continue
      const ballot = refKey(message.poll.poll)
      const pending = pendingVotes.get(ballot)
      if (pending && compareMessages(message, pending.message) >= 0) pendingVotes.delete(ballot)
    }
    renderSavedMessages(log, [...messages, ...[...sent.values()].filter(message => !received.has(refKey(refOf(message))))],
      session.participant, copy, {
        emptyText: 'No Nearby messages yet.',
        unconfirmed: key => sent.has(key) && !received.has(key),
        pendingVote: key => pendingVotes.get(key)?.option,
        vote: (ballot, option) => publish('', { poll: { kind: 'vote', poll: ballot, option } }),
      })
  }
  async function publish(text: string, options?: SendOptions): Promise<string> {
    if (!connection || !valid()) {
      close()
      throw new Error('Nearby room access changed.')
    }
    const prepared = connection.session.chat.prepare(text, options)
    try {
      await prepared.publish()
      return 'Sent.'
    } catch (error) {
      if (!(error instanceof NearbyPublicationUnconfirmed) || signal.aborted) throw error
      // The radio acknowledgement keeps our choice visible while the tally
      // continues to reflect the votes read from chat.
      const vote = prepared.message.poll
      if (vote?.kind === 'vote') {
        pendingVotes.set(refKey(vote.poll), { message: prepared.message, option: vote.option })
        status.textContent = 'Vote sent over Bluetooth. Delivery unconfirmed.'
      } else {
        sent.set(refKey(refOf(prepared.message)), prepared.message)
        status.textContent = 'Sent over Bluetooth. Delivery unconfirmed.'
      }
      paint()
      return status.textContent
    }
  }
  form.onsubmit = event => {
    event.preventDefault()
    if (send.disabled || !input.value.trim()) return
    send.disabled = true
    const draft = input.value
    void publish(draft.trim()).then(() => {
      if (input.value === draft) input.value = ''
    }, () => {
      status.textContent = 'Could not send over Bluetooth. Your message is still in the composer.'
    }).finally(() => { send.disabled = false })
  }
  poll.onclick = () => createPoll(async ballot => { await publish('', { poll: ballot }) }, signal)
  function disconnected() {
    if (signal.aborted) return
    stop()
    form.hidden = true
    log.hidden = true
    log.replaceChildren()
    status.textContent = 'Nearby Bluetooth disconnected. Close this view and open it again to reconnect.'
  }
  async function connect(access: NearbyRoom, canRetryDiscovery = true): Promise<NearbyConnection> {
    const options = { room: { ...access, onRemoved: disconnected, onClosed: disconnected }, signal, onDisconnect: disconnected }
    const picker = desktopPicker
    if (!picker) return connectNearbyRoom(options)

    signal.throwIfAborted()
    const scan = crypto.randomUUID()
    const buttons = new Map<string, HTMLButtonElement>()
    let showedDevice = false
    const cancel = () => { void picker.choose(scan, '') }
    const unsubscribe = picker.subscribe(scan, candidates => {
      showedDevice ||= candidates.length > 0
      for (const [id, button] of buttons) {
        if (candidates.some(candidate => candidate.id === id)) continue
        button.parentElement?.remove()
        buttons.delete(id)
      }
      for (const { id, name } of candidates) {
        let button = buttons.get(id)
        if (!button) {
          button = document.createElement('button')
          button.type = 'button'
          button.onclick = async () => {
            if (await picker.choose(scan, id) && !signal.aborted && !devices.hidden) {
              devices.hidden = true
              status.textContent = 'Opening the room over Bluetooth…'
            }
          }
          const row = document.createElement('li')
          row.append(button)
          devices.append(row)
          buttons.set(id, button)
        }
        button.textContent = name
      }
      devices.hidden = buttons.size === 0
      status.textContent = buttons.size ? 'Choose a device to connect.' : 'Looking for nearby devices…'
    })
    signal.addEventListener('abort', cancel, { once: true })
    let discoveryError: DOMException
    try {
      status.textContent = 'Looking for nearby devices…'
      if (!await picker.arm(scan)) throw new Error('Could not start Bluetooth discovery.')
      signal.throwIfAborted()
      return await connectNearbyRoom(options)
    } catch (error) {
      // Electron can cancel the first chooser while the Bluetooth adapter starts.
      // Retry only within the original click and before showing any devices.
      if (!canRetryDiscovery || showedDevice || signal.aborted || !navigator.userActivation?.isActive ||
          !(error instanceof DOMException) || error.name !== 'NotFoundError') throw error
      discoveryError = error
    } finally {
      unsubscribe()
      signal.removeEventListener('abort', cancel)
      await picker.choose(scan, '')
      devices.hidden = true
      devices.replaceChildren()
    }
    // Give the native adapter time to settle before opening another chooser.
    await new Promise<void>(resolve => setTimeout(resolve, 750))
    signal.throwIfAborted()
    if (!navigator.userActivation?.isActive) throw discoveryError
    return connect(access, false)
  }
  choose.onclick = () => {
    if (!room || !valid()) return close()
    choose.disabled = true
    status.textContent = 'Opening the room over Bluetooth…'
    const access = room
    void connect(access).then(opened => {
      if (signal.aborted || !valid()) {
        void opened.close().catch(() => {})
        if (!signal.aborted) close()
        return
      }
      connection = opened
      const expiresAt = Number(access.credential?.tags.find(tag => tag[0] === 'expiration')?.[1])
      const endsAt = Math.min(Number.isFinite(expiresAt) ? expiresAt : Infinity, access.endsAt ?? Infinity)
      if (Number.isFinite(endsAt)) expiry = setTimeout(close, Math.max(0, endsAt * 1000 - Date.now()))
      unwatch = opened.session.chat.onChange(paint)
      choose.hidden = true
      form.hidden = false
      log.hidden = false
      status.textContent = 'Bluetooth connected.'
      paint()
      input.focus()
    }, error => {
      if (signal.aborted) return
      choose.disabled = false
      if (error instanceof EpochRefusedError && error.refused === 'unknown') {
        status.textContent = 'Ask the room host to let you in, then try again.'
      } else if (error instanceof DOMException && error.name === 'NotFoundError') {
        status.textContent = desktopPicker
          ? 'Bluetooth scan ended. Check that Nearby is on for this room, then scan again.'
          : 'Choose a device with Nearby enabled for this room.'
      } else {
        status.textContent = 'Could not open the room over Bluetooth. Check Nearby on the other device and try again.'
      }
    })
  }

  dialog.addEventListener('close', () => { stop(); dialog.remove() }, { once: true })
  window.addEventListener('pagehide', close, { signal })
  window.addEventListener('storage', () => { if (!valid()) close() }, { signal })
  document.addEventListener('visibilitychange', () => { if (document.hidden) close() }, { signal })
  dialog.append(heading, status, devices, log, form, actions)
  document.body.append(dialog)
  dialog.showModal()
  void prepare().then(options => {
    if (signal.aborted) return
    room = options
    choose.disabled = false
    status.textContent = 'Turn on Nearby for this room on the other device, then choose it here.'
  }, error => {
    if (signal.aborted) return
    status.textContent = error instanceof Error ? error.message : 'Could not read saved room access.'
  })
  return close
}
