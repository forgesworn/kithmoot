export const BLOCKED_ATTACHMENT_ERROR = 'Attachments from blocked contacts are not downloaded.'

export interface AttachmentSender {
  participant: string
  speaker?: string
}

/**
 * Fail-closed check before any network fetch for an attachment.
 * Returns true if the sender (or transcript speaker) is blocked, or if the
 * block check itself throws.
 */
export function isBlockedAttachmentSender(
  sender: AttachmentSender,
  isBlocked: (pubkey: string) => boolean,
): boolean {
  try {
    if (isBlocked(sender.participant)) return true
    if (sender.speaker && isBlocked(sender.speaker)) return true
    return false
  } catch {
    return true
  }
}

export async function runUnblockedAttachmentFetch<T>(
  sender: AttachmentSender,
  isBlocked: (pubkey: string) => boolean,
  fetcher: () => Promise<T>,
): Promise<T> {
  if (isBlockedAttachmentSender(sender, isBlocked)) {
    throw new Error(BLOCKED_ATTACHMENT_ERROR)
  }
  return fetcher()
}
