import { pollHex, type VeilPollLink } from '../../src/veil-room-poll.js'

export function veilPollUrl(base: string, link: VeilPollLink): string {
  const url = new URL('poll.html', base)
  const fragment = new URLSearchParams({ node: link.origin, poll: link.poll })
  if (link.ticket) {
    fragment.set('authority', link.authority)
    fragment.set('ticket', link.ticket)
  }
  url.hash = fragment.toString()
  return url.href
}

export function readVeilPollLink(hash: string): VeilPollLink | undefined {
  if (hash.length > 640) return undefined
  const fragment = new URLSearchParams(hash.slice(1))
  const origin = fragment.get('node'), authority = fragment.get('authority'), poll = fragment.get('poll'), ticket = fragment.get('ticket')
  if (fragment.size !== (ticket === null ? 2 : 4) || !pollHex(poll) || !origin) return undefined
  try {
    const url = new URL(origin)
    if (url.protocol !== 'https:' || url.origin !== origin || url.port || !url.hostname.includes('.') || /^[0-9.]+$/.test(url.hostname)
      || /\.(localhost|local|internal|home|invalid)$/.test(url.hostname)) return undefined
    if (ticket === null && authority === null) return { origin, poll }
    if (pollHex(ticket) && pollHex(authority)) return { origin, poll, ticket, authority }
    return undefined
  } catch { return undefined }
}
