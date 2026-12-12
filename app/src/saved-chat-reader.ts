import type { EventArchive } from '../../src/archive.js'
import { peekRekeyEvent } from '../../src/epoch.js'
import { KINDS } from '../../src/kinds.js'
import type { ChatMessage } from '../../src/chat.js'
import { compareMessages } from '../../src/message-order.js'
import { refKey, refOf, resolveConversation, type MessageRef } from '../../src/messages.js'
import { chatPollResults } from '../../src/chat-polls.js'
import { pollCard } from './chat-poll-ui.js'
import type { RelayTransport } from '../../src/relay-pool.js'

/** ChatLog uses its normal authenticated archive decoder. A saved view has
 * no relay subscriptions, signing key, delivery receipts or live presence. */
export const archiveOnlyTransport: RelayTransport = {
  subscribe: () => () => {},
  publish: async () => { throw new Error('Reconnect before sending to this room.') },
  close: () => {},
}

/** A later retained authority decision must never be hidden behind an
 * incomplete archive read. A full page also requires live admission. */
export async function savedEpochReadable(archive: EventArchive, roomId: string, authority: string, epoch: number): Promise<boolean> {
  const limit = 1000
  let complete = true
  try {
    const rekeys = await archive.read({ kind: KINDS.ROOM_REKEY, d: roomId, checked: true, limit, onIncomplete: () => { complete = false } })
    return complete && rekeys.length < limit && !rekeys.some(event => (peekRekeyEvent(event, { roomId, authority }) ?? 0) > epoch)
  } catch { return false }
}

export function renderSavedMessages(log: HTMLElement, messages: ChatMessage[], participant: string, copy: (text: string) => Promise<boolean>,
  options: {
    emptyText?: string
    unconfirmed?(key: string): boolean
    pendingVote?(key: string): number | undefined
    vote?(ballot: MessageRef, option: number): Promise<void | string>
  } = {}): void {
  const fragment = document.createDocumentFragment()
  const polls = chatPollResults(messages, participant)
  for (const { original, shown, retracted } of [...resolveConversation(messages).byKey.values()].sort((a, b) => compareMessages(a.original, b.original))) {
    const row = document.createElement('div')
    row.className = 'msg ' + (original.participant === participant ? 'mine' : 'theirs')
    row.dataset.messageId = original.id
    row.dataset.messageAuthor = original.participant
    row.dataset.sentAt = String(original.sentAt)
    const header = document.createElement('div')
    header.className = 'messageHeader'
    header.textContent = (original.name || original.participant.slice(0, 12)) + ' · ' + new Date(original.sentAt * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    const body = document.createElement('div')
    body.className = 'bubble'
    const ref = refOf(original)
    const key = refKey(ref)
    const poll = retracted ? undefined : polls.get(key)
    const vote = options.vote
    if (poll) body.append(pollCard(poll, vote ? option => vote(ref, option) : undefined, copy, options.pendingVote?.(key)))
    else body.textContent = retracted ? 'Message removed' : shown.text
    if (!retracted) for (const attachment of shown.attachments ?? []) {
      const file = document.createElement('div')
      file.textContent = attachment.name || 'Attachment'
      body.append(file)
    }
    if (options.unconfirmed?.(key)) {
      const delivery = document.createElement('small')
      delivery.textContent = 'Delivery unconfirmed'
      body.append(' ', delivery)
    }
    row.append(header, body)
    fragment.append(row)
  }
  if (!fragment.childNodes.length) {
    const empty = document.createElement('p')
    empty.className = 'note'
    empty.textContent = options.emptyText ?? 'No saved messages are available on this device.'
    fragment.append(empty)
  }
  log.replaceChildren(fragment)
}
