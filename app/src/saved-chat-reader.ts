import type { ChatMessage } from '../../src/chat.js'
import { compareMessages } from '../../src/message-order.js'
import { resolveConversation } from '../../src/messages.js'
import type { RelayTransport } from '../../src/relay-pool.js'

/** ChatLog uses its normal authenticated archive decoder. A saved view has
 * no relay subscriptions, signing key, delivery receipts or live presence. */
export const archiveOnlyTransport: RelayTransport = {
  subscribe: () => () => {},
  publish: async () => { throw new Error('Reconnect before sending to this room.') },
  close: () => {},
}

export function renderSavedMessages(log: HTMLElement, messages: ChatMessage[], participant: string): void {
  const fragment = document.createDocumentFragment()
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
    body.textContent = retracted ? 'Message removed' : shown.text
    if (!retracted) for (const attachment of shown.attachments ?? []) {
      const file = document.createElement('div')
      file.textContent = attachment.name || 'Attachment'
      body.append(file)
    }
    row.append(header, body)
    fragment.append(row)
  }
  if (!fragment.childNodes.length) {
    const empty = document.createElement('p')
    empty.className = 'note'
    empty.textContent = 'No saved messages are available on this device.'
    fragment.append(empty)
  }
  log.replaceChildren(fragment)
}
