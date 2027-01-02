import { roomStreamName } from './channel-names.js'
import { RESERVED_CHANNELS } from './epoch.js'

/** The original text field and every non-conversation statement keep this limit. */
export const MAX_CHAT_TEXT_LENGTH = 2_000
export const MAX_INLINE_CHAT_BYTES = 32_000
// Include the credential, preview and any outer JSON escaping. NIP-44 padding,
// base64 and the event still need to fit inside a 64 KiB relay frame.
const MAX_CHAT_PLAINTEXT_BYTES = 40_960
const encoder = new TextEncoder()
const otherStreams = new Set(['diagnostics', 'broadcast-preparation', 'broadcast-live', 'call-studio'])

/** The Unicode flag makes a paired surrogate one code point outside this range. */
export function fitsInlineChat(text: string, channel?: string): boolean {
  if (text.length <= MAX_CHAT_TEXT_LENGTH) return true
  if (text.length > MAX_INLINE_CHAT_BYTES || /[\ud800-\udfff]/u.test(text)) return false
  if (channel !== undefined) {
    const name = channel.trim().toLowerCase()
    if (roomStreamName(name) || RESERVED_CHANNELS.includes(name) || otherStreams.has(name)) return false
  }
  return encoder.encode(text).length <= MAX_INLINE_CHAT_BYTES
}

export function inlineChatPreview(text: string): string {
  const start = text.slice(0, 480).replace(/[\ud800-\udbff]$/, '')
  return 'Long message. Update KithMoot to read the full text.\n\n' + start + '…'
}

// The composer sends envelope 1. Budget for the actual JSON escaping in
// both fields and leave room for credentials and ordinary message metadata.
// The codec checks the complete envelope, including optional attachments.
export function fitsInlineDraft(text: string, channel?: string): boolean {
  if (text.length <= MAX_CHAT_TEXT_LENGTH) return true
  if (!fitsInlineChat(text, channel)) return false
  const fields = JSON.stringify({ text: inlineChatPreview(text), longText: text })
  return encoder.encode(fields).length <= MAX_CHAT_PLAINTEXT_BYTES - 2_048
}

export function fitsChatPlaintext(plaintext: string): boolean {
  return plaintext.length <= MAX_CHAT_PLAINTEXT_BYTES && encoder.encode(plaintext).length <= MAX_CHAT_PLAINTEXT_BYTES
}
