import type { ChatLog } from '../../src/chat.js'
import type { RoomSession } from '../../src/session.js'

const UNJOINED_CHAT_ERROR = 'join the room before using chat'

/**
 * Returns a session's main chat log once `join()` has constructed it, or
 * `undefined` while admission is still in flight.
 *
 * `RoomSession.prototype.chat` intentionally throws before `join()` completes
 * so chat stays gated behind room admission. UI listeners (`onChange`, focus,
 * scroll, channel rendering and search) can run during that window because
 * the app assigns `session` before awaiting `join()`.
 */
export function joinedChat(session: Pick<RoomSession, 'chat'> | undefined): ChatLog | undefined {
  if (!session) return undefined
  try {
    return session.chat
  } catch (error) {
    if (error instanceof Error && error.message === UNJOINED_CHAT_ERROR) return undefined
    throw error
  }
}
