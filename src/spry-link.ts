import { finalizeEvent, getPublicKey, verifyEvent, type Event } from 'nostr-tools/pure'
import { getConversationKey, encrypt, decrypt } from 'nostr-tools/nip44'
import { noticeThrottles, relayDials, relayReason, type RelayDialGate } from './relay-dial-gate.js'

export interface SpryControlEndpoint { publicKey: string; relays: string[] }
const hex = /^[a-f0-9]{64}$/
const keyBytes = (key: string) => Uint8Array.from(key.match(/../g)!.map(value => parseInt(value, 16)))

/** Only endpoints explicitly approved by the pairing flow may be contacted. */
export function parseSpryControl(value: string): SpryControlEndpoint {
  if (value.length > 2048) throw new Error('Invalid Spry address.')
  const uri = new URL(value)
  if (uri.protocol !== 'spry:' || !hex.test(uri.hostname) || uri.username || uri.password || uri.port || uri.hash || !['', '/'].includes(uri.pathname)) throw new Error('Invalid Spry address.')
  const relays: string[] = []
  for (const [name, value] of uri.searchParams) {
    if (name !== 'relay' || value.length > 256) throw new Error('Invalid Spry relay.')
    const url = new URL(value)
    // A trailing dot (`localhost.`) would slip a local name past the suffix check.
    if (url.protocol !== 'wss:' || !url.hostname.includes('.') || url.hostname.endsWith('.') || url.username || url.password || url.hash || url.search ||
      /^\[|^[0-9.]+$/.test(url.hostname) || /(?:^|\.)(?:localhost|local|internal|invalid|test)$/.test(url.hostname)) throw new Error('Invalid Spry relay.')
    if (relays.includes(url.href)) throw new Error('Invalid Spry relay.')
    relays.push(url.href)
  }
  if (!relays.length || relays.length > 4) throw new Error('Invalid Spry relay.')
  return { publicKey: uri.hostname, relays: relays.sort() }
}
function tag(event: Event, name: string): string | undefined {
  const found = event.tags.filter(tag => tag[0] === name)
  return found.length === 1 && found[0].length === 2 ? found[0][1] : undefined
}
export function spryNodeCard(value: unknown, now = Math.floor(Date.now() / 1000)): Event | undefined {
  try {
    if (!value || typeof value !== 'object' || JSON.stringify(value).length > 2048) return undefined
    const event = value as Event
    if (event.kind !== 24183 || !Number.isSafeInteger(event.created_at) || event.created_at > now + 60 ||
      typeof event.content !== 'string' || event.content.length > 256 || !Array.isArray(event.tags) || event.tags.length > 8 || !verifyEvent(event)) return undefined
    const expiry = Number(tag(event, 'expiration'))
    if (!Number.isSafeInteger(expiry) || expiry <= now || expiry > now + 660 || expiry > event.created_at + 600) return undefined
    const content = JSON.parse(event.content)
    if (content.v !== 1 || content.profile !== 'spry-peer-v1' || typeof content.address !== 'string' || !/^\[(?:fc|fd)[a-fA-F0-9:]+\]:3745$/.test(content.address)) return undefined
    // URL's IPv6 parser rejects invalid groups, zone IDs and mapped addresses.
    new URL(`http://${content.address}`)
    return { id: event.id, pubkey: event.pubkey, created_at: event.created_at, kind: event.kind, content: event.content,
      tags: event.tags.map(tag => [...tag]), sig: event.sig }
  } catch { return undefined }
}

/** The only two spellings of a `spry-standard-v1` card's content: Spry writes
 *  the first. Stricter than Spry's own verifier, which parses the JSON, so a
 *  second implementation can compare two strings and never disagree about
 *  `1.0`, duplicate keys or whitespace. */
const STANDARD_CONTENT = ['{"profile":"spry-standard-v1","v":1}', '{"v":1,"profile":"spry-standard-v1"}']

/**
 * A standard-profile node card (spry-turn `docs/supervised-mode.md`, "The
 * `spry-standard-v1` node card"): kind 24183 signed by the node's control key,
 * exactly one `expiration` tag no more than 600 seconds after `created_at` and
 * in the future, `created_at` at most 60 seconds ahead, and content naming the
 * profile and nothing else. It carries no address and is never a peer route:
 * `spryNodeCard` refuses it, and this refuses a peer card.
 */
export function spryStandardCard(value: unknown, now = Math.floor(Date.now() / 1000)): Event | undefined {
  try {
    if (!value || typeof value !== 'object' || JSON.stringify(value).length > 2048) return undefined
    const event = value as Event
    if (event.kind !== 24183 || !Number.isSafeInteger(event.created_at) || event.created_at > now + 60 ||
      typeof event.content !== 'string' || !STANDARD_CONTENT.includes(event.content) ||
      !Array.isArray(event.tags) || event.tags.length !== 1 || !verifyEvent(event)) return undefined
    const expiry = tag(event, 'expiration')
    if (expiry === undefined || !/^[0-9]{1,15}$/.test(expiry)) return undefined
    const at = Number(expiry)
    if (at <= now || at > now + 660 || at > event.created_at + 600) return undefined
    return { id: event.id, pubkey: event.pubkey, created_at: event.created_at, kind: event.kind, content: event.content,
      tags: event.tags.map(tag => [...tag]), sig: event.sig }
  } catch { return undefined }
}

/** A Spry request that failed. `status` is the node's HTTP status (403 a
 *  refusal, 404 a path it does not know, 409 out of date, 429 busy), or 0 when
 *  the node could not be reached or its answer could not be read. The message
 *  is the pairing hint; callers redeeming another member's relay replace it. */
export class SpryRequestError extends Error {
  /** The node's refusal code (`pairing-unknown`, `grant-other-pairing`,
   *  `grants-full`), from a node new enough to send one. */
  readonly code?: string
  /** Which of an older node's exact refusal texts the body carried, by number:
   *  1 "Approval required.", 2 "Spry is no longer paired. Pair it again.",
   *  3 "Spry is already helping too many calls." The text itself is not kept. */
  readonly legacy?: SpryLegacyRefusal
  constructor(readonly status = 0, message = "Spry couldn't connect. Check the pairing in Settings › Calls and try again.", refusal: SpryRefusal = {}) {
    super(message)
    this.name = 'SpryRequestError'
    if (refusal.code !== undefined) this.code = refusal.code
    if (refusal.legacy !== undefined) this.legacy = refusal.legacy
  }
}

export type SpryLegacyRefusal = 1 | 2 | 3
export interface SpryRefusal { code?: string; legacy?: SpryLegacyRefusal }
const LEGACY_REFUSALS: readonly string[] = ['Approval required.', 'Spry is no longer paired. Pair it again.', 'Spry is already helping too many calls.']
/** What a refusal body says, kept only as a code of the expected shape and
 *  which old node text it matched exactly. Anything else says nothing. */
export function spryRefusal(body: unknown): SpryRefusal {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return {}
  const raw = body as { error?: unknown; code?: unknown }
  const out: SpryRefusal = {}
  if (typeof raw.code === 'string' && /^[a-z][a-z-]{0,39}$/.test(raw.code)) out.code = raw.code
  const legacy = typeof raw.error === 'string' ? LEGACY_REFUSALS.indexOf(raw.error) : -1
  if (legacy >= 0) out.legacy = (legacy + 1) as SpryLegacyRefusal
  return out
}

/** The least time between two control requests through one relay. */
export const SPRY_CONTROL_SPACING_MS = 1_000
/** When each control relay may carry the next request, process-wide. */
const controlTurns = new Map<string, number>()

/** Take the next turn on `relay`: how long to wait before using it. Turns
 *  are at least `SPRY_CONTROL_SPACING_MS` apart, however many rooms ask. */
export function spryControlTurn(relay: string, now = Date.now()): number {
  const at = Math.max(now, controlTurns.get(relay) ?? 0)
  controlTurns.set(relay, at + SPRY_CONTROL_SPACING_MS)
  if (controlTurns.size > 64) for (const [url, next] of controlTurns) if (next <= now) controlTurns.delete(url)
  return at - now
}

/** Forget every relay's turn. For tests. */
export function resetSpryControlTurns(): void { controlTurns.clear() }

/** Signed NIP-44 control, pinned to the node identity selected during pairing.
 *  Each relay carries at most one request a second from this process, and a
 *  relay that says `rate-limited:` (in an `OK`, a `CLOSED` or a `NOTICE`) is
 *  left alone, with every pool's writes to it, until its hold ends. */
export async function spryControlRequest(endpoint: string, path: string, body: object, secret: string,
  now = Math.floor(Date.now() / 1000), socketFactory = (url: string): WebSocket => new WebSocket(url), gate: RelayDialGate = relayDials): Promise<Record<string, unknown>> {
  const target = parseSpryControl(endpoint)
  if (!hex.test(secret) || JSON.stringify(body).length > 8192) throw new Error('Invalid Spry request.')
  const key = keyBytes(secret), pubkey = getPublicKey(key), conversation = getConversationKey(key, target.publicKey)
  const request = finalizeEvent({ kind: 24181, created_at: now, tags: [['p', target.publicKey], ['expiration', String(now + 30)]],
    content: encrypt(JSON.stringify({ v: 1, path, body }), conversation) }, key)
  const usable = target.relays.filter(relay => !gate.writeHeld(relay))
  // Every relay asked us to slow down: as busy as a node answering 429.
  if (!usable.length) throw new SpryRequestError(429)
  return new Promise((resolve, reject) => {
    const sockets: WebSocket[] = []
    const waits = new Set<ReturnType<typeof setTimeout>>()
    let finished = false, live = usable.length
    const timer = setTimeout(() => finish(undefined), 10000)
    function finish(value: Record<string, unknown> | undefined, status = 0, refused?: unknown): void {
      if (finished) return
      finished = true; clearTimeout(timer)
      for (const wait of waits) clearTimeout(wait)
      for (const socket of sockets) { socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null; socket.close() }
      if (value) resolve(value)
      // A signed reply: its refusal body is the node's own.
      else reject(new SpryRequestError(status, undefined, spryRefusal(refused)))
    }
    /** This relay asked us to slow down: hold it and stop using it. */
    function throttled(relay: string, socket: WebSocket): void {
      gate.throttled(relay)
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null
      socket.close()
      if (--live === 0) finish(undefined, 429)
    }
    for (const relay of usable) {
      const wait = spryControlTurn(relay)
      if (wait <= 0) open(relay)
      else { const handle = setTimeout(() => { waits.delete(handle); if (!finished) open(relay) }, wait); waits.add(handle) }
    }
    function open(relay: string): void {
      if (gate.writeHeld(relay)) { if (--live === 0) finish(undefined, 429); return }
      let socket: WebSocket
      try { socket = socketFactory(relay) } catch { return }
      sockets.push(socket)
      let count = 0, auth: string | undefined, challenges = 0, publications = 0
      const subscribe = () => socket.send(JSON.stringify(['REQ', 'spry-reply', { kinds: [24182], '#p': [pubkey], '#e': [request.id], since: now - 60, limit: 8 }]))
      socket.onopen = subscribe
      socket.onmessage = message => {
        try {
          if (typeof message.data !== 'string' || message.data.length > 25088 || ++count > 64) { socket.close(); return }
          const frame = JSON.parse(message.data)
          if (frame[0] === 'AUTH' && typeof frame[1] === 'string' && frame[1].length <= 256 && ++challenges <= 4) {
            const proof = finalizeEvent({ kind: 22242, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['relay', relay], ['challenge', frame[1]]] }, key)
            auth = proof.id; socket.send(JSON.stringify(['AUTH', proof])); return
          }
          if (frame[0] === 'NOTICE' && typeof frame[1] === 'string' && noticeThrottles(frame[1])) { throttled(relay, socket); return }
          if ((frame[0] === 'CLOSED' && typeof frame[2] === 'string' && relayReason(frame[2]) === 'rate-limited') ||
            (frame[0] === 'OK' && frame[1] === request.id && frame[2] === false && typeof frame[3] === 'string' && relayReason(frame[3]) === 'rate-limited')) {
            throttled(relay, socket); return
          }
          if (frame[0] === 'OK' && frame[1] === auth && frame[2] === true) { auth = undefined; subscribe(); return }
          if (frame[0] === 'EOSE' && frame[1] === 'spry-reply' && !auth && ++publications <= 4) { socket.send(JSON.stringify(['EVENT', request])); return }
          if (frame[0] !== 'EVENT' || frame[1] !== 'spry-reply') return
          const event = frame[2] as Event, current = Math.floor(Date.now() / 1000)
          if (!event || event.pubkey !== target.publicKey || event.kind !== 24182 || !Number.isSafeInteger(event.created_at) || event.created_at > current + 60 ||
            !Array.isArray(event.tags) || event.tags.length > 8 || tag(event, 'p') !== pubkey || tag(event, 'e') !== request.id ||
            !Number.isSafeInteger(Number(tag(event, 'expiration'))) || Number(tag(event, 'expiration')) <= current ||
            Number(tag(event, 'expiration')) > Math.min(current + 90, event.created_at + 30) || !verifyEvent(event)) return
          const result = JSON.parse(decrypt(event.content, conversation))
          if (result.v !== 1 || !Number.isInteger(result.status) || result.status < 200 || result.status > 599 || !result.body || typeof result.body !== 'object' || Array.isArray(result.body) || JSON.stringify(result.body).length > 8192) return
          finish(result.status === 200 ? result.body : undefined, result.status, result.body)
        } catch { /* Ignore malformed or unauthenticated relay traffic. */ }
      }
      // Cleared first: Node's WebSocket fires error again when one that never
      // opened is closed, which would recurse until the stack runs out.
      socket.onerror = () => { socket.onerror = null; socket.close() }
    }
  })
}
