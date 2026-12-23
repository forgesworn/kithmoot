import { originStunGuess, stunFromTurnUrl } from '../ice-defaults.js'
import type { IceResolution } from './webrtc.js'

const FETCH_TIMEOUT_MS = 4000

interface TurnCredentialResponse {
  urls: string[]
  username: string
  credential: string
  ttl?: number
}

/**
 * Fetches one TURN credential from a deployer's endpoint - the same
 * response shape and timeout budget as the web app's own
 * `fetchTurnCredential` in app/src/main.ts (see server/turn-credentials.mjs
 * for what answers it). A malformed or slow response is treated the same
 * as no endpoint at all: the caller decides the fallback.
 *
 * Sends no `Origin` header. A browser's fetch adds one automatically for a
 * cross-origin request; a plain Node fetch has none to add, because a Node
 * process is not a page with an origin of its own. `applyCors` in
 * server/turn-credentials.mjs treats a request with no `Origin` header as
 * "not a cross-origin browser request" and lets it through regardless of
 * `ALLOWED_ORIGINS` - that is an existing, documented property of the
 * endpoint (see the comment on `applyCors` there: "a caller that omits
 * Origin entirely bypasses this regardless"), not a hole this opens: a
 * `curl` from the box itself already has exactly the same access, and
 * CORS was only ever a check on what a *browser* running someone else's
 * page is allowed to read back, not a login. Setting an `Origin` header
 * here to the link's own origin would not gain anything - it would only
 * risk a 403 on a box whose `ALLOWED_ORIGINS` does not happen to list it -
 * so this deliberately sends none, the same as any other server-side
 * caller of this endpoint.
 */
async function fetchTurnCredential(endpoint: string, fetchImpl: typeof fetch): Promise<TurnCredentialResponse | undefined> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await fetchImpl(endpoint, { signal: controller.signal })
    if (!res.ok) return undefined
    const body = (await res.json()) as Partial<TurnCredentialResponse>
    if (!Array.isArray(body.urls) || body.urls.length === 0 || !body.username || !body.credential) return undefined
    return { urls: body.urls, username: body.username, credential: body.credential, ttl: body.ttl }
  } catch {
    return undefined
  } finally {
    clearTimeout(timeout)
  }
}

export interface ResolveNodeIceOptions {
  /** The origin to derive STUN/TURN from - the room link's own origin for
   *  `join`, or `--base` for `create`. Anything `new URL` accepts as a
   *  base; only its `protocol`, `hostname` and origin are read. */
  origin: string
  /** A TURN credential endpoint the deployer runs, resolved against
   *  `origin` (`KITHMOOT_TURN_ENDPOINT`). There is no default: without one
   *  no credential is requested and no STUN host is derived. */
  turnEndpoint?: string
  /** Injectable for tests; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch
}

/**
 * Ask only the configured issuer. Plain TURN can also supply STUN on
 * the same listener. Without a usable login, provide no extra servers.
 * Explicit room and device configurations are handled by the caller.
 */
export async function resolveNodeIceServers(opts: ResolveNodeIceOptions): Promise<IceResolution> {
  const fetchImpl = opts.fetchImpl ?? fetch
  const origin = new URL(opts.origin)

  const credential = opts.turnEndpoint ? await fetchTurnCredential(new URL(opts.turnEndpoint, origin).href, fetchImpl) : undefined
  if (credential) {
    const stunUrls = [...new Set(credential.urls.map(stunFromTurnUrl).filter((u): u is string => u !== undefined))]
    return {
      iceUrls: [...stunUrls, ...credential.urls],
      turn: { username: credential.username, credential: credential.credential },
    }
  }

  return { iceUrls: originStunGuess(origin) }
}
