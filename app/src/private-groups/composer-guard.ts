import { COPY } from './copy.js'

/**
 * Ordinary room composers refuse text that carries a private group code. Rooms
 * travel through relays, and a code posted there is the easiest way to leak
 * one. This is a cheap string test on every ordinary send, so it stays pure.
 */
const GUIDE_LINE = COPY['C-P9-13']
const FRAME = /(?:VMI2|PG1|KMM1):[A-Za-z0-9+/=:-]{12,}/
const FAKE = /(?:^|\s)PGFAKE-(?:pass|join|invite|reply):/

export function looksLikePrivateGroupCode(text: string): boolean {
  if (!text) return false
  return text.includes(GUIDE_LINE) || text.includes('KithMoot private group invitation.') || FRAME.test(text) || FAKE.test(text)
}

/** The message to show beside the composer, or undefined when the text may be sent. */
export function composerRefusal(text: string): string | undefined {
  return looksLikePrivateGroupCode(text) ? COPY['C-RM-1'] : undefined
}
