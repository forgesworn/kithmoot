/**
 * A paste too long for one message goes up as an encrypted text document, and
 * the message carries a count, a pointer and the first 600 characters
 * (`useLongText` in main.ts; `longChatPreviewBody` on Android, word for word).
 * Copying that message should give the whole paste, so the copy reads the
 * document; these say which attachment it is and whether its text belongs to
 * the message. The sender writes both the words and the file name, so neither
 * decides whether a file is read as text: the attachment safety decision does.
 */

/** The count is grouped in the sender's own locale: "12,345", "12.345", "12 345". */
const HEADER = /^Shared full text \([^()\n]{1,40} characters\)\. Open the encrypted document to read or copy everything\.\n\n/
/** `message-` and an ISO 8601 UTC time with its colons and full stop as hyphens. */
const DOCUMENT_NAME = /^message-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.txt$/

export interface LongTextShare {
  /** The attachment that holds the full text. */
  index: number
  /** The start of the text, as the message shows it, without the closing ellipsis. */
  head: string
}

/** The long paste behind a message, or undefined for an ordinary message. */
export function longTextShare(text: string, attachments: readonly { name?: string; type?: string }[] | undefined): LongTextShare | undefined {
  const header = HEADER.exec(text)
  if (!header || !text.endsWith('…')) return undefined
  let index = -1
  attachments?.forEach((a, i) => {
    const type = a.type?.split(';')[0]?.trim().toLowerCase()
    if (DOCUMENT_NAME.test(a.name ?? '') && (type === undefined || type === '' || type === 'text/plain')) index = i
  })
  return index < 0 ? undefined : { index, head: text.slice(header[0].length, -1) }
}

/** The document's text when it starts with what the message showed, so a copy
 *  never hands over words that differ from the ones on screen; otherwise
 *  undefined, and only the message is copied. */
export function fullTextOf(share: LongTextShare, documentText: string): string | undefined {
  return documentText.startsWith(share.head) ? documentText : undefined
}
