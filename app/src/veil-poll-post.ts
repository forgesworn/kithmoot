import type { Event, EventTemplate } from 'nostr-tools/pure'
import type { WindowNostr } from 'nostr-tools/nip07'
import { verifyEventUncached } from '../../src/verify.js'
import { pollHex } from '../../src/veil-room-poll.js'

export function pollPostRelay(input: string): string {
  try {
    const relay = new URL(input.trim())
    if (relay.protocol === 'wss:' && !relay.username && !relay.password && !relay.search && !relay.hash) return relay.href
  } catch { /* Use the same guidance for a malformed or unsupported address. */ }
  throw Error('Enter a secure relay address beginning with wss://.')
}

/** An extension may return a different account or modify the draft. Neither is
 * authorised to leave the device by the preview the person approved. */
export async function signPollPost(signer: WindowNostr, pubkey: string, content: string): Promise<Event> {
  const created_at = Math.floor(Date.now() / 1000)
  const draft: EventTemplate = { kind: 1, created_at, tags: [], content }
  const signed = await signer.signEvent(draft)
  if (!signed || !pollHex(pubkey) || signed.pubkey !== pubkey || signed.created_at !== created_at || signed.kind !== 1
    || signed.content !== content || !Array.isArray(signed.tags) || signed.tags.length !== 0) {
    throw Error('The signer returned a different account or draft.')
  }
  const event = { kind: 1, created_at, content, tags: [], pubkey, id: signed.id, sig: signed.sig }
  if (!verifyEventUncached(event)) throw Error('The signer returned an invalid event.')
  return event
}

/** A single public post needs one attributable OK receipt from the chosen
 * relay. The socket owns no account connection, subscription or auth grant. */
export function publishPollPost(relay: string, event: Event, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const address = pollPostRelay(relay)
    const socket = new WebSocket(address)
    const listeners = new AbortController()
    let finished = false
    const timeout = setTimeout(() => finish('The relay did not confirm the post.'), 8_000)
    const abort = () => finish('Publication cancelled.')
    function finish(error?: string): void {
      if (finished) return
      finished = true
      clearTimeout(timeout)
      signal.removeEventListener('abort', abort)
      listeners.abort()
      socket.close()
      if (error) reject(Error(error))
      else resolve()
    }
    signal.addEventListener('abort', abort, { once: true })
    socket.addEventListener('open', () => {
      try { socket.send(JSON.stringify(['EVENT', event])) } catch { finish('The post could not be sent.') }
    }, { once: true, signal: listeners.signal })
    socket.addEventListener('message', message => {
      if (typeof message.data !== 'string' || message.data.length > 8192) return
      let answer: unknown
      try { answer = JSON.parse(message.data) } catch { return }
      if (!Array.isArray(answer) || answer[0] !== 'OK' || answer[1] !== event.id) return
      if (answer[2] === true) finish()
      else if (answer[2] === false) finish('The relay declined the post.')
    }, { signal: listeners.signal })
    socket.addEventListener('error', () => finish('The relay could not be reached.'), { once: true, signal: listeners.signal })
    socket.addEventListener('close', () => finish('The relay closed before confirming the post.'), { once: true, signal: listeners.signal })
  })
}
