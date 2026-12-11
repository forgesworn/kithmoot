import { assertV3OnionHostname } from '../../src/anonymous.js'
import { openTorChat, type TorRoomUpdate } from '../../src/tor-room.js'

type TorRoom = Awaited<ReturnType<typeof openTorChat>>
type RoomAttempt = { controller: AbortController; room?: TorRoom }

function browserRoomPage(url: URL): boolean {
  if (window.top !== window || !window.isSecureContext || !['http:', 'https:'].includes(url.protocol)) return false
  try { assertV3OnionHostname(url.hostname); return true } catch { return false }
}

const url = new URL(window.location.href)
const unavailable = document.querySelector<HTMLElement>('#unavailable')!
if (browserRoomPage(url)) {
  const entry = document.querySelector<HTMLFormElement>('#entry')!
  const field = document.querySelector<HTMLTextAreaElement>('#invite')!
  const base = url.origin + url.pathname
  let active: RoomAttempt | undefined
  let closing: Promise<void> | undefined
  let onUpdate: ((state: TorRoomUpdate) => void) | undefined

  async function leave(abort = false) {
    if (closing) return closing
    const attempt = active
    active = undefined
    if (abort || !attempt?.room) attempt?.controller.abort()
    if (!attempt?.room) return
    closing = attempt.room.close()
    try { await closing } finally { closing = undefined }
  }

  const roomWindow = window as Window & { torRoom?: unknown }
  roomWindow.torRoom = {
    async open(input: unknown) {
      if (active || closing) return { error: 'Close the current room first.' }
      const attempt: RoomAttempt = { controller: new AbortController() }
      active = attempt
      try {
        const room = await openTorChat(input, update => {
          if (active !== attempt) return
          if (update.type === 'closed') active = undefined
          onUpdate?.(update)
        }, attempt.controller.signal, () => ({ base, WebSocket: window.WebSocket }))
        if (active !== attempt) {
          await room.close()
          return { error: 'The room was closed.' }
        }
        attempt.room = room
        return { invite: room.invite }
      } catch (error) {
        if (active === attempt) active = undefined
        return { error: error instanceof Error ? error.message : 'Could not open the room.' }
      }
    },
    async send(text: unknown) {
      const room = active?.room
      if (!room) return false
      try { await room.send(text); return true } catch { return false }
    },
    leave: () => leave(),
    onUpdate: (listener: (state: TorRoomUpdate) => void) => { onUpdate = listener },
  }

  if (url.hash) {
    field.value = url.href
    window.history.replaceState(null, '', url.pathname)
  }
  window.addEventListener('pagehide', () => { void leave(true).catch(() => {}) })
  window.addEventListener('pageshow', event => { if (event.persisted) window.location.reload() })
  unavailable.hidden = true
  entry.hidden = false
}
