/**
 * Web, packaged desktop and Node clients have no built-in third-party
 * discovery service. A chosen room or device may supply its own ICE
 * servers. A successful deployment TURN login can also supply STUN
 * on the same listener. An absent login adds no discovery hosts.
 *
 * Relay-only rooms have separate approval and transport checks.
 * Empty discovery settings alone do not enforce relay-only routing.
 */

/**
 * The literal STUN URL this app used to hand out as its own default,
 * before this origin started deriving one instead. Every join URL encoded
 * under the old default carried exactly this one entry and nothing else in
 * its ICE hint - encodeRoomUrl never wrote anything else for a room that
 * had not named its own servers - so a link carrying only this one URL is
 * indistinguishable from "this room never named its own ICE servers", and
 * isDefaultIceUrls below treats it exactly the same way: as the default,
 * with no automatic fallback. A room that had deliberately and only ever named Google's STUN
 * server by itself cannot be told apart from that old default, and is
 * upgraded the same way - see docs/decisions.md, 2026-09-13.
 */
export const LEGACY_DEFAULT_ICE_URLS: string[] = ['stun:stun.l.google.com:19302']

/** A failed issuer must never silently contact an unrelated service. */
export const DEFAULT_STUN_URLS: readonly string[] = Object.freeze([])

/**
 * This app's own ICE default: no host named at all. A room that has never
 * set its own ICE servers carries this, and resolveIceServers derives
 * whatever this origin can offer at connect time - see the module comment
 * above.
 */
export const DEFAULT_ICE_URLS: string[] = []

/**
 * True when `urls` is the built-in default - either the current empty
 * default, or the old literal Google default a link made before this
 * origin started deriving its own still carries. Compared by content, not
 * by reference. A room that named other servers - including Google's STUN
 * server alongside anything else - keeps exactly what it named.
 */
export function isDefaultIceUrls(urls: string[]): boolean {
  if (urls.length === 0) return true
  return urls.length === LEGACY_DEFAULT_ICE_URLS.length && urls.every((u, i) => u === LEGACY_DEFAULT_ICE_URLS[i])
}

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

/** True for a hostname that only ever means "this machine" - a STUN or TURN
 *  hint aimed at one of these would be naming this same device to itself. */
export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(hostname.toLowerCase())
}

/**
 * Derives the `stun:` URL for the same host and port as a plain `turn:`
 * URL, e.g. `turn:example.com:3478` becomes
 * `stun:example.com:3478`. coturn answers a STUN Binding request on
 * exactly the listener it answers a TURN Allocate on, so a URL already
 * known to work for this room's minted TURN credential is a safer guess
 * for STUN than a bare hostname guess would be. Any `?transport=...` suffix is TURN-only and is
 * dropped.
 *
 * A `turns:` URL is deliberately not converted into `stuns:`. STUN over
 * TLS is an optional browser protocol and Safari rejects an
 * RTCPeerConnection configuration containing it with NotSupportedError.
 * The original `turns:` URL remains in the returned TURN server, with its
 * credential, so this only avoids inventing an unnecessary and less
 * interoperable extra URL. Returns undefined for anything except `turn:`.
 */
export function stunFromTurnUrl(turnUrl: string): string | undefined {
  const match = /^turn:(.+)$/i.exec(turnUrl.trim())
  if (!match) return undefined
  const hostAndPort = match[1].split('?')[0].trim()
  if (!hostAndPort) return undefined
  return `stun:${hostAndPort}`
}

/**
 * Removes a redundant plain TURN/TCP alternative from the operator's
 * browser default. WebKit rejects the otherwise standard
 * `turn:host:port?transport=tcp` spelling with SyntaxError. The deployment
 * also supplies `turns:` on its TLS listener, which is TURN over TCP with
 * transport security, so omitting the rejected plain-TCP alternative still
 * leaves both UDP TURN and firewall-friendly TCP TURN available.
 *
 * This applies only to URLs returned by this origin's `/turn` endpoint.
 * Room-authored ICE hints remain the room author's explicit choice.
 */
export function browserDefaultTurnUrls(urls: string[]): string[] {
  return urls.filter(url => !/^turn:[^?]+\?transport=tcp$/i.test(url.trim()))
}

/**
 * Keep the existing resolver interface for deployed clients. No origin
 * implies permission to contact a separate STUN provider.
 */
export function originStunGuess(_origin: { protocol: string; hostname: string }): string[] {
  return [...DEFAULT_STUN_URLS]
}
