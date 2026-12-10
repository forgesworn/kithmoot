const KEY = 'kithmoot.call-turn-issuer.v1'
const ACCESS_CODE = /^[A-Za-z0-9_-]{43,128}$/

export interface TurnIssuer {
  endpoint: string
  accessCode: string
}

export function parseTurnIssuer(endpoint: string, accessCode: string): TurnIssuer | undefined {
  endpoint = endpoint.trim()
  accessCode = accessCode.trim()
  if (!endpoint && !accessCode) return undefined
  try {
    if (!endpoint.startsWith('https://') || endpoint.length > 2048 || /[\\\x00-\x20\x7f?#]/.test(endpoint)) throw new Error()
    const url = new URL(endpoint)
    if (url.username || url.password || !ACCESS_CODE.test(accessCode)) throw new Error()
    return { endpoint: url.href, accessCode }
  } catch {
    throw new Error('Enter an HTTPS address and the access code from your call relay operator.')
  }
}

export function loadTurnIssuer(storage: Pick<Storage, 'getItem'>): TurnIssuer | undefined {
  const saved = storage.getItem(KEY)
  if (saved === null) return undefined
  const { endpoint, accessCode } = JSON.parse(saved) as TurnIssuer
  return parseTurnIssuer(endpoint, accessCode)
}

export function saveTurnIssuer(storage: Pick<Storage, 'setItem' | 'removeItem'>, issuer?: TurnIssuer): void {
  if (issuer) storage.setItem(KEY, JSON.stringify(issuer))
  else storage.removeItem(KEY)
}
